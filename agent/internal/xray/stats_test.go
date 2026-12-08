package xray

import (
	"reflect"
	"testing"

	"google.golang.org/protobuf/encoding/protowire"
)

func stat(name string, value int64) []byte {
	b := appendString(nil, 1, name)
	b = protowire.AppendTag(b, 2, protowire.VarintType)
	return protowire.AppendVarint(b, uint64(value))
}

func TestQueryStatsRequestEncoding(t *testing.T) {
	fields := map[protowire.Number]any{}
	err := eachField(queryStatsRequest("user>>>", true), func(n protowire.Number, typ protowire.Type, v []byte) error {
		if typ == protowire.BytesType {
			fields[n] = string(v)
		} else {
			fields[n] = typ
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if fields[1] != "user>>>" || fields[2] != protowire.VarintType {
		t.Fatalf("fields = %v", fields)
	}
	// reset=false 按 proto3 规则省略
	if len(queryStatsRequest("x", false)) != 3 {
		t.Fatal("reset=false should be omitted")
	}
}

func TestParseStats(t *testing.T) {
	var resp []byte
	for _, s := range [][]byte{
		stat("user>>>u1>>>traffic>>>uplink", 100),
		stat("user>>>u1>>>traffic>>>downlink", 2000),
		stat("user>>>u2>>>traffic>>>downlink", 5),
		stat("user>>>u3>>>traffic>>>downlink", 0),
		stat("user>>>relay:out1>>>traffic>>>uplink", 9999),
		stat("user>>>relay:out1>>>traffic>>>downlink", 8888),
		stat("user>>>u1>>>online", 3),
		stat("inbound>>>api>>>traffic>>>uplink", 9),
	} {
		resp = appendMessage(resp, 1, s)
	}
	stats, err := parseStats(resp)
	if err != nil {
		t.Fatal(err)
	}
	if stats["user>>>u1>>>traffic>>>downlink"] != 2000 {
		t.Fatalf("stats = %v", stats)
	}
	got := map[string]Traffic{}
	for name, v := range stats {
		if email, dir, ok := parseUserTrafficName(name); ok && v != 0 {
			tr := got[email]
			if dir == "uplink" {
				tr.Up += v
			} else {
				tr.Down += v
			}
			got[email] = tr
		}
	}
	want := map[string]Traffic{"u1": {Up: 100, Down: 2000}, "u2": {Down: 5}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v", got)
	}
}

func TestParseUsersStats(t *testing.T) {
	ip := func(addr string) []byte {
		b := appendString(nil, 1, addr)
		b = protowire.AppendTag(b, 2, protowire.VarintType)
		return protowire.AppendVarint(b, 1764806400)
	}
	user := func(email string, ips ...string) []byte {
		b := appendString(nil, 1, email)
		for _, a := range ips {
			b = appendMessage(b, 2, ip(a))
		}
		// traffic 字段被忽略
		return appendMessage(b, 3, nil)
	}
	var resp []byte
	for _, u := range [][]byte{
		// IPv4 去重、IPv4-mapped IPv6 与 IPv4 合并、同 /64 下多个 IPv6 /128 合并为 1
		user("u1", "1.1.1.1", "::ffff:1.1.1.1", "2.2.2.2", "2001:db8:1234:5678::1", "2001:db8:1234:5678:abcd::99"),
		// 不同 /64 分别计数
		user("u2", "2001:db8:1234:5678::1", "2001:db8:1234:5679::1"),
		user("relay:out1", "4.4.4.4"),
		user("u3", "", "not-an-ip"),
	} {
		resp = appendMessage(resp, 1, u)
	}
	got, err := parseUsersStats(resp)
	if err != nil {
		t.Fatal(err)
	}
	if want := map[string]int{"u1": 3, "u2": 2}; !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}

func TestNormalizeOnlineIP(t *testing.T) {
	cases := []struct {
		in   string
		want string
		ok   bool
	}{
		{"1.2.3.4", "1.2.3.4", true},
		{"  1.2.3.4 ", "1.2.3.4", true},
		{"::ffff:1.2.3.4", "1.2.3.4", true},
		{"2001:db8:1234:5678::1", "2001:db8:1234:5678::/64", true},
		{"2001:db8:1234:5678:ffff:ffff:ffff:ffff", "2001:db8:1234:5678::/64", true},
		{"[2001:db8:1234:5678::2]:443", "2001:db8:1234:5678::/64", true},
		{"2001:db8:1234:5678::1%eth0", "2001:db8:1234:5678::/64", true},
		{"", "", false},
		{"invalid", "", false},
	}
	for _, tc := range cases {
		got, ok := NormalizeOnlineIP(tc.in)
		if ok != tc.ok || got != tc.want {
			t.Errorf("NormalizeOnlineIP(%q) = (%q, %v), want (%q, %v)", tc.in, got, ok, tc.want, tc.ok)
		}
	}
}
