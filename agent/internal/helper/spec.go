// Package helper 实现 root oneshot 助手（ADR-0006）：读取 Agent 写下的声明式期望状态文件，
// 把它当作不可信输入严格校验，然后执行预定义动作（节点调优、防火墙联动、端口跳跃转发）。
// 助手不提供任何执行任意命令的通道：所有命令的参数都由校验过的整数与常量拼成。
package helper

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"syscall"

	"github.com/Jazee6/air-node/agent/internal/protocol"
)

const (
	// SpecVersion 是 desired.json 的格式版本
	SpecVersion = 1

	// DesiredDir 是 Agent 写入 desired.json 的目录（位于 Agent 的状态目录下，归 airnode 所有）
	DesiredDir  = "helper"
	DesiredFile = "desired.json"
	// StatusDir 是 helper 自己的目录：root 所有，airnode 只能读取 status.json
	StatusDir  = "/var/lib/airnode-helper"
	StatusFile = "status.json"

	maxDesiredSize  = 64 << 10
	maxPorts        = 256
	maxHops         = 16
	minHopPort      = 1024
	reservedAPIPort = 10085
)

// Desired 是 Agent 写给 helper 的期望状态。
type Desired struct {
	Version int             `json:"version"`
	Tuning  protocol.Tuning `json:"tuning"`
	// TCPPorts 与 UDPPorts 是当前入站监听的端口（升序、不重复）
	TCPPorts []int `json:"tcpPorts"`
	UDPPorts []int `json:"udpPorts"`
	// Hops 是 Hysteria2 的端口跳跃：UDP Start–End 转发到 Port
	Hops []protocol.HopRule `json:"hops"`
}

// FromState 由期望状态计算 helper 的期望状态：端口来自入站，端口跳跃来自 Hysteria2 入站。
func FromState(state protocol.DesiredState) Desired {
	d := Desired{Version: SpecVersion, TCPPorts: []int{}, UDPPorts: []int{}, Hops: []protocol.HopRule{}}
	if state.Tuning != nil {
		d.Tuning = *state.Tuning
	}
	for _, in := range state.Inbounds {
		if in.Protocol == protocol.ProtocolHysteria2 {
			d.UDPPorts = append(d.UDPPorts, in.Port)
			if r := in.Transport.HopPorts; r != nil {
				d.Hops = append(d.Hops, protocol.HopRule{Start: r.Start, End: r.End, Port: in.Port})
			}
			continue
		}
		d.TCPPorts = append(d.TCPPorts, in.Port)
	}
	d.TCPPorts = sortedUnique(d.TCPPorts)
	d.UDPPorts = sortedUnique(d.UDPPorts)
	slices.SortFunc(d.Hops, func(a, b protocol.HopRule) int { return a.Start - b.Start })
	return d
}

func sortedUnique(ports []int) []int {
	out := slices.Clone(ports)
	slices.Sort(out)
	return slices.Compact(out)
}

func validPort(p int) bool { return p >= 1 && p <= 65535 }

// Validate 严格校验期望状态；任何不符合都整体拒绝。
func (d *Desired) Validate() error {
	if d.Version != SpecVersion {
		return fmt.Errorf("unsupported version %d", d.Version)
	}
	if d.Tuning.Generation < 0 || d.Tuning.Generation > 1<<53 {
		return fmt.Errorf("invalid generation %d", d.Tuning.Generation)
	}
	for name, ports := range map[string][]int{"tcpPorts": d.TCPPorts, "udpPorts": d.UDPPorts} {
		if len(ports) > maxPorts {
			return fmt.Errorf("%s: too many ports (%d)", name, len(ports))
		}
		for i, p := range ports {
			if !validPort(p) {
				return fmt.Errorf("%s: invalid port %d", name, p)
			}
			if i > 0 && ports[i-1] >= p {
				return fmt.Errorf("%s: ports must be sorted and unique", name)
			}
		}
	}
	if len(d.Hops) > maxHops {
		return fmt.Errorf("hops: too many rules (%d)", len(d.Hops))
	}
	for i, h := range d.Hops {
		if h.Start < minHopPort || !validPort(h.End) || h.Start >= h.End {
			return fmt.Errorf("hops: invalid range %d-%d", h.Start, h.End)
		}
		if h.Start <= reservedAPIPort && reservedAPIPort <= h.End {
			return fmt.Errorf("hops: range %d-%d covers reserved port %d", h.Start, h.End, reservedAPIPort)
		}
		if !slices.Contains(d.UDPPorts, h.Port) {
			return fmt.Errorf("hops: target port %d is not a udp inbound", h.Port)
		}
		// 范围内不得包含其他 UDP 入站的端口：否则会劫持它们的流量
		for _, p := range d.UDPPorts {
			if p != h.Port && p >= h.Start && p <= h.End {
				return fmt.Errorf("hops: range %d-%d contains udp inbound port %d", h.Start, h.End, p)
			}
		}
		for _, o := range d.Hops[:i] {
			if h.Start <= o.End && o.Start <= h.End {
				return fmt.Errorf("hops: ranges %d-%d and %d-%d overlap", o.Start, o.End, h.Start, h.End)
			}
		}
	}
	return nil
}

// Encode 返回稳定的 JSON 编码（Agent 据此判断是否需要重写文件）。
func (d Desired) Encode() []byte {
	raw, _ := json.MarshalIndent(d, "", "  ")
	return append(raw, '\n')
}

// readUntrusted 读取 airnode 所有目录中的小文件：使用 os.OpenRoot 限制在父级目录之内，
// 拒绝父目录组件与目标文件的符号链接，只接受普通文件并限制大小。
func readUntrusted(path string, limit int64) ([]byte, error) {
	clean := filepath.Clean(path)
	dir := filepath.Dir(clean)
	base := filepath.Dir(dir)
	dirName := filepath.Base(dir)
	fileName := filepath.Base(clean)

	baseRoot, err := os.OpenRoot(base)
	if err != nil {
		return nil, err
	}
	defer baseRoot.Close()

	subRoot := baseRoot
	if dir != base {
		fi, err := baseRoot.Lstat(dirName)
		if err != nil {
			return nil, err
		}
		if fi.Mode()&os.ModeSymlink != 0 {
			return nil, fmt.Errorf("%s: parent directory is a symlink", fileName)
		}
		if !fi.IsDir() {
			return nil, fmt.Errorf("%s: parent is not a directory", fileName)
		}
		sr, err := baseRoot.OpenRoot(dirName)
		if err != nil {
			return nil, err
		}
		defer sr.Close()
		fiAfter, err := baseRoot.Lstat(dirName)
		if err != nil {
			return nil, err
		}
		srInfo, err := sr.Stat(".")
		if err != nil {
			return nil, err
		}
		if fiAfter.Mode()&os.ModeSymlink != 0 || !os.SameFile(fiAfter, srInfo) {
			return nil, fmt.Errorf("%s: parent directory changed during open", fileName)
		}
		subRoot = sr
	}

	f, err := subRoot.OpenFile(fileName, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("%s is not a regular file", fileName)
	}
	if info.Size() > limit {
		return nil, fmt.Errorf("%s is too large", fileName)
	}
	raw, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(raw)) > limit {
		return nil, fmt.Errorf("%s is too large", fileName)
	}
	return raw, nil
}

// ReadDesired 读取并校验 desired.json，返回内容与其 SHA-256。
// 文件所在目录归 airnode 所有：不跟随符号链接，只接受普通文件，限制大小。
func ReadDesired(path string) (*Desired, string, error) {
	raw, err := readUntrusted(path, maxDesiredSize)
	if err != nil {
		return nil, "", err
	}
	d, err := ParseDesired(raw)
	if err != nil {
		return nil, "", err
	}
	sum := sha256.Sum256(raw)
	return d, hex.EncodeToString(sum[:]), nil
}

// ParseDesired 解析并校验：拒绝未知字段与尾随内容。
func ParseDesired(raw []byte) (*Desired, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	var d Desired
	if err := dec.Decode(&d); err != nil {
		return nil, fmt.Errorf("invalid desired.json: %w", err)
	}
	if err := dec.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		return nil, errors.New("invalid desired.json: trailing data")
	}
	if d.TCPPorts == nil || d.UDPPorts == nil || d.Hops == nil {
		return nil, errors.New("invalid desired.json: missing fields")
	}
	if err := d.Validate(); err != nil {
		return nil, fmt.Errorf("invalid desired.json: %w", err)
	}
	return &d, nil
}

// ReadStatus 读取 helper 写回的执行结果（Agent 调用）。
func ReadStatus(path string) (*protocol.HelperStatus, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var st protocol.HelperStatus
	if err := json.Unmarshal(raw, &st); err != nil {
		return nil, err
	}
	if st.Hops == nil {
		st.Hops = []protocol.HopRule{}
	}
	return &st, nil
}
