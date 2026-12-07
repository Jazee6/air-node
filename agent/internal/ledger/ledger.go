// Package ledger 是 Agent 的本地流量账本（ADR-0005）：在 bbolt 中按 (userId, periodStart)
// 维护当前账本纪元下的累计流量，以及控制面已确认落库的基线。
//
// 累计值让落库幂等：重发、乱序与断连后补报都不会重复计费。账本文件丢失或损坏时，
// 新建的账本带有新的随机纪元，控制面会把新累计值整体视为增量。
package ledger

import (
	"crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"sort"
	"time"

	bolt "go.etcd.io/bbolt"
)

var (
	bucketMeta     = []byte("meta")
	bucketCounters = []byte("counters")
	// bucketPeriods 记录每个用户最近已知的周期：用户刚被移除时，残留连接上的流量仍归入这个周期
	bucketPeriods = []byte("periods")
	keyEpoch      = []byte("epoch")
)

// Key 标识一个计数器。
type Key struct {
	UserID      string
	PeriodStart int64
}

// Counter 是一个 (用户, 周期) 的累计值与已确认基线。
type Counter struct {
	Up      int64 `json:"up"`
	Down    int64 `json:"down"`
	AckUp   int64 `json:"ackUp"`
	AckDown int64 `json:"ackDown"`
	// UpdatedAt 是最近一次累加流量的时刻（毫秒）
	UpdatedAt int64 `json:"updatedAt"`
}

// Total 返回累计的上下行之和。
func (c Counter) Total() int64 { return c.Up + c.Down }

// Unconfirmed 返回尚未被控制面确认的流量。
func (c Counter) Unconfirmed() int64 { return max(0, c.Up-c.AckUp) + max(0, c.Down-c.AckDown) }

// Entry 是一条带键的计数器。
type Entry struct {
	Key
	Counter
}

// Delta 是一次统计周期内某个用户的流量增量。
type Delta struct {
	UserID string
	Up     int64
	Down   int64
}

type Ledger struct {
	db    *bolt.DB
	epoch string
}

// Open 打开账本；文件损坏时改名保留并新建账本（新纪元）。
// 权限不足、磁盘空间不足、锁超时等非损坏错误直接返回，避免误将正常账本改名丢弃。
func Open(path string) (*Ledger, error) {
	l, err := open(path)
	if err == nil {
		return l, nil
	}
	if !isCorruptDB(err) {
		return nil, err
	}
	corrupt := fmt.Sprintf("%s.corrupt-%d", path, time.Now().Unix())
	if renameErr := os.Rename(path, corrupt); renameErr != nil {
		return nil, fmt.Errorf("open ledger: %w (rename: %v)", err, renameErr)
	}
	return open(path)
}

func isCorruptDB(err error) bool {
	return errors.Is(err, bolt.ErrInvalid) ||
		errors.Is(err, bolt.ErrChecksum) ||
		errors.Is(err, bolt.ErrVersionMismatch) ||
		errors.Is(err, bolt.ErrInvalidMapping)
}

func open(path string) (*Ledger, error) {
	db, err := bolt.Open(path, 0o600, &bolt.Options{Timeout: 5 * time.Second})
	if err != nil {
		return nil, err
	}
	l := &Ledger{db: db}
	err = db.Update(func(tx *bolt.Tx) error {
		for _, name := range [][]byte{bucketMeta, bucketCounters, bucketPeriods} {
			if _, err := tx.CreateBucketIfNotExists(name); err != nil {
				return err
			}
		}
		meta := tx.Bucket(bucketMeta)
		if e := meta.Get(keyEpoch); e != nil {
			l.epoch = string(e)
			return nil
		}
		l.epoch = newEpoch()
		return meta.Put(keyEpoch, []byte(l.epoch))
	})
	if err != nil {
		_ = db.Close()
		return nil, err
	}
	return l, nil
}

func newEpoch() string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func (l *Ledger) Close() error { return l.db.Close() }

// Epoch 返回账本纪元。
func (l *Ledger) Epoch() string { return l.epoch }

func encodeKey(k Key) []byte {
	b := make([]byte, 0, len(k.UserID)+9)
	b = append(b, k.UserID...)
	b = append(b, 0)
	return binary.BigEndian.AppendUint64(b, uint64(k.PeriodStart))
}

func decodeKey(b []byte) (Key, bool) {
	if len(b) < 9 || b[len(b)-9] != 0 {
		return Key{}, false
	}
	return Key{UserID: string(b[:len(b)-9]), PeriodStart: int64(binary.BigEndian.Uint64(b[len(b)-8:]))}, true
}

func getCounter(bkt *bolt.Bucket, k []byte) Counter {
	var c Counter
	if raw := bkt.Get(k); raw != nil {
		_ = json.Unmarshal(raw, &c)
	}
	return c
}

func putCounter(bkt *bolt.Bucket, k []byte, c Counter) error {
	raw, err := json.Marshal(c)
	if err != nil {
		return err
	}
	return bkt.Put(k, raw)
}

// Add 在一个事务中更新各用户的当前周期并累加流量。
// periods 是当前期望状态中各用户的周期起点；不在其中的用户使用最近已知的周期，
// 从未见过的用户的流量被丢弃，返回其 ID。
func (l *Ledger) Add(periods map[string]int64, deltas []Delta, now time.Time) (unknown []string, err error) {
	err = l.db.Update(func(tx *bolt.Tx) error {
		pb := tx.Bucket(bucketPeriods)
		cb := tx.Bucket(bucketCounters)
		for id, start := range periods {
			if start == 0 {
				continue
			}
			v := binary.BigEndian.AppendUint64(nil, uint64(start))
			if old := pb.Get([]byte(id)); old == nil || string(old) != string(v) {
				if err := pb.Put([]byte(id), v); err != nil {
					return err
				}
			}
		}
		for _, d := range deltas {
			if d.Up == 0 && d.Down == 0 {
				continue
			}
			raw := pb.Get([]byte(d.UserID))
			if len(raw) != 8 {
				unknown = append(unknown, d.UserID)
				continue
			}
			k := encodeKey(Key{UserID: d.UserID, PeriodStart: int64(binary.BigEndian.Uint64(raw))})
			c := getCounter(cb, k)
			c.Up += d.Up
			c.Down += d.Down
			c.UpdatedAt = now.UnixMilli()
			if err := putCounter(cb, k, c); err != nil {
				return err
			}
		}
		return nil
	})
	return unknown, err
}

// Entries 返回全部计数器，按用户与周期排序。
func (l *Ledger) Entries() ([]Entry, error) {
	var out []Entry
	err := l.db.View(func(tx *bolt.Tx) error {
		return tx.Bucket(bucketCounters).ForEach(func(k, v []byte) error {
			key, ok := decodeKey(k)
			if !ok {
				return nil
			}
			var c Counter
			if err := json.Unmarshal(v, &c); err != nil {
				return nil
			}
			out = append(out, Entry{Key: key, Counter: c})
			return nil
		})
	})
	sort.Slice(out, func(i, j int) bool {
		if out[i].UserID != out[j].UserID {
			return out[i].UserID < out[j].UserID
		}
		return out[i].PeriodStart < out[j].PeriodStart
	})
	return out, err
}

// Confirmed 是控制面回执的累计值。
type Confirmed struct {
	Key
	Up   int64
	Down int64
}

// Confirm 把控制面已落库的累计值记为已确认基线；纪元不符的回执被忽略（属于旧账本）。
func (l *Ledger) Confirm(epoch string, confirmed []Confirmed) error {
	if epoch != l.epoch {
		return nil
	}
	return l.db.Update(func(tx *bolt.Tx) error {
		cb := tx.Bucket(bucketCounters)
		for _, e := range confirmed {
			k := encodeKey(e.Key)
			if cb.Get(k) == nil {
				continue
			}
			c := getCounter(cb, k)
			c.AckUp = max(c.AckUp, min(e.Up, c.Up))
			c.AckDown = max(c.AckDown, min(e.Down, c.Down))
			if err := putCounter(cb, k, c); err != nil {
				return err
			}
		}
		return nil
	})
}

// Prune 删除已全部确认、且不再是该用户当前周期的计数器。
// 当前周期的计数器即使已确认也必须保留：同一纪元下累计值不能回退，否则后续流量会被当作乱序忽略。
func (l *Ledger) Prune() error {
	return l.PruneStale(nil, time.Time{})
}

// PruneStale 除执行 Prune 之外，还会清理不再属于 active、已全部确认且最近更新不晚于 cutoff 的已移除用户计数器及周期缓存。
func (l *Ledger) PruneStale(active map[string]bool, cutoff time.Time) error {
	return l.db.Update(func(tx *bolt.Tx) error {
		cb := tx.Bucket(bucketCounters)
		pb := tx.Bucket(bucketPeriods)
		var stale [][]byte
		remainingUsers := map[string]bool{}
		err := cb.ForEach(func(k, v []byte) error {
			key, ok := decodeKey(k)
			if !ok {
				return nil
			}
			var c Counter
			if json.Unmarshal(v, &c) != nil {
				remainingUsers[key.UserID] = true
				return nil
			}
			if c.Unconfirmed() == 0 {
				raw := pb.Get([]byte(key.UserID))
				periodChanged := len(raw) == 8 && int64(binary.BigEndian.Uint64(raw)) != key.PeriodStart
				removedStale := active != nil && !active[key.UserID] &&
					(cutoff.IsZero() || (c.UpdatedAt > 0 && c.UpdatedAt <= cutoff.UnixMilli()))
				if periodChanged || removedStale {
					stale = append(stale, append([]byte(nil), k...))
					return nil
				}
			}
			remainingUsers[key.UserID] = true
			return nil
		})
		if err != nil {
			return err
		}
		for _, k := range stale {
			if err := cb.Delete(k); err != nil {
				return err
			}
		}
		if active != nil {
			var stalePeriods [][]byte
			err = pb.ForEach(func(k, _ []byte) error {
				uid := string(k)
				if !active[uid] && !remainingUsers[uid] {
					stalePeriods = append(stalePeriods, append([]byte(nil), k...))
				}
				return nil
			})
			if err != nil {
				return err
			}
			for _, k := range stalePeriods {
				if err := pb.Delete(k); err != nil {
					return err
				}
			}
		}
		return nil
	})
}
