package helper

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/Jazee6/air-node/agent/internal/protocol"
)

// fakeRunner 记录每次调用；responses 按 "name arg..." 前缀匹配返回输出与错误
type fakeRunner struct {
	calls     []string
	stdins    []string
	responses map[string]fakeResponse
}

type fakeResponse struct {
	out string
	err error
}

func (f *fakeRunner) Run(_ context.Context, stdin []byte, name string, args ...string) (string, error) {
	cmd := strings.Join(append([]string{name}, args...), " ")
	f.calls = append(f.calls, cmd)
	if stdin != nil {
		f.stdins = append(f.stdins, string(stdin))
	}
	if r, ok := f.responses[cmd]; ok {
		return r.out, r.err
	}
	return "", nil
}

func (f *fakeRunner) called(cmd string) bool {
	for _, c := range f.calls {
		if c == cmd {
			return true
		}
	}
	return false
}

func validDesired() Desired {
	return Desired{
		Version:  1,
		Tuning:   protocol.Tuning{Network: true, Resources: true, TimeSync: true, Firewall: true, Generation: 1},
		TCPPorts: []int{443, 8443},
		UDPPorts: []int{443},
		Hops:     []protocol.HopRule{{Start: 20000, End: 30000, Port: 443}},
	}
}

func TestFromState(t *testing.T) {
	state := protocol.DesiredState{
		Inbounds: []protocol.Inbound{
			{Protocol: "vless", Port: 8443},
			{Protocol: "vless", Port: 443},
			{Protocol: "hysteria2", Port: 443, Transport: protocol.Transport{Type: "hysteria", HopPorts: &protocol.PortRange{Start: 20000, End: 30000}}},
		},
		Tuning: &protocol.Tuning{Firewall: true, Generation: 3},
	}
	d := FromState(state)
	if err := d.Validate(); err != nil {
		t.Fatal(err)
	}
	if got := d.TCPPorts; len(got) != 2 || got[0] != 443 || got[1] != 8443 {
		t.Fatalf("tcp %v", got)
	}
	if len(d.Hops) != 1 || d.Hops[0].Port != 443 || !d.Tuning.Firewall || d.Tuning.Generation != 3 {
		t.Fatalf("%+v", d)
	}
	// 没有调优（旧控制面）时全部关闭，端口跳跃照常
	if d := FromState(protocol.DesiredState{}); d.Tuning != (protocol.Tuning{}) || d.TCPPorts == nil || d.Hops == nil {
		t.Fatalf("%+v", d)
	}
}

func TestParseDesiredRejectsInvalidInput(t *testing.T) {
	good := validDesired().Encode()
	if _, err := ParseDesired(good); err != nil {
		t.Fatal(err)
	}
	cases := map[string]func(d map[string]any){
		"unknown field":      func(d map[string]any) { d["exec"] = "rm -rf /" },
		"unknown tuning key": func(d map[string]any) { d["tuning"].(map[string]any)["kernel"] = true },
		"invalid port":       func(d map[string]any) { d["tcpPorts"] = []int{0} },
		"port too large":     func(d map[string]any) { d["udpPorts"] = []int{65536} },
		"unsorted ports":     func(d map[string]any) { d["tcpPorts"] = []int{8443, 443} },
		"duplicated ports":   func(d map[string]any) { d["tcpPorts"] = []int{443, 443} },
		"version":            func(d map[string]any) { d["version"] = 2 },
		"missing ports":      func(d map[string]any) { delete(d, "tcpPorts") },
		"string port":        func(d map[string]any) { d["tcpPorts"] = []any{"443; reboot"} },
		"hop target": func(d map[string]any) {
			d["hops"] = []map[string]int{{"start": 20000, "end": 30000, "port": 8443}}
		},
		"hop range": func(d map[string]any) {
			d["hops"] = []map[string]int{{"start": 30000, "end": 20000, "port": 443}}
		},
		"hop privileged port": func(d map[string]any) {
			d["hops"] = []map[string]int{{"start": 80, "end": 2000, "port": 443}}
		},
		"hop covers api port": func(d map[string]any) {
			d["hops"] = []map[string]int{{"start": 10000, "end": 10100, "port": 443}}
		},
		"hop hijacks udp port": func(d map[string]any) {
			d["udpPorts"] = []int{443, 25000}
		},
		"too many ports": func(d map[string]any) {
			ports := make([]int, 300)
			for i := range ports {
				ports[i] = i + 1
			}
			d["tcpPorts"] = ports
		},
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			var d map[string]any
			_ = json.Unmarshal(good, &d)
			mutate(d)
			raw, _ := json.Marshal(d)
			if _, err := ParseDesired(raw); err == nil {
				t.Fatalf("accepted %s", raw)
			}
		})
	}
	for _, suffix := range []string{`{"version":1}`, `}`, `]`} {
		if _, err := ParseDesired(append(append([]byte(nil), good...), []byte(suffix)...)); err == nil {
			t.Fatalf("accepted trailing data %q", suffix)
		}
	}
}

func TestReadDesiredRefusesSymlinksAndLargeFiles(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "secret")
	_ = os.WriteFile(target, validDesired().Encode(), 0o600)
	link := filepath.Join(dir, "desired.json")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	if _, _, err := ReadDesired(link); err == nil {
		t.Fatal("followed a symlink")
	}
	// 父目录本身是符号链接（指向外部目录或同级目录）：必须拒绝
	secretDir := t.TempDir()
	_ = os.WriteFile(filepath.Join(secretDir, "desired.json"), validDesired().Encode(), 0o600)
	stateDir := t.TempDir()
	parentLink := filepath.Join(stateDir, "helper")
	if err := os.Symlink(secretDir, parentLink); err != nil {
		t.Fatal(err)
	}
	if _, _, err := ReadDesired(filepath.Join(parentLink, "desired.json")); err == nil {
		t.Fatal("followed an external parent directory symlink")
	}
	_ = os.Remove(parentLink)
	realSub := filepath.Join(stateDir, "real")
	_ = os.Mkdir(realSub, 0o755)
	_ = os.WriteFile(filepath.Join(realSub, "desired.json"), validDesired().Encode(), 0o600)
	if err := os.Symlink("real", parentLink); err != nil {
		t.Fatal(err)
	}
	if _, _, err := ReadDesired(filepath.Join(parentLink, "desired.json")); err == nil {
		t.Fatal("followed a relative parent directory symlink")
	}

	big := filepath.Join(dir, "big.json")
	_ = os.WriteFile(big, make([]byte, maxDesiredSize+1), 0o600)
	if _, _, err := ReadDesired(big); err == nil {
		t.Fatal("accepted a large file")
	}
	fifo := filepath.Join(dir, "dir.json")
	_ = os.Mkdir(fifo, 0o700)
	if _, _, err := ReadDesired(fifo); err == nil {
		t.Fatal("accepted a directory")
	}
}

// newRoot 构造一个假的根文件系统：/proc/sys、/proc/meminfo、/proc/swaps
func newRoot(t *testing.T, memKB int, swaps string) string {
	t.Helper()
	root := t.TempDir()
	for _, s := range networkSysctls {
		p := filepath.Join(root, "proc/sys", strings.ReplaceAll(s.key, ".", "/"))
		_ = os.MkdirAll(filepath.Dir(p), 0o755)
		_ = os.WriteFile(p, []byte("orig-"+s.key+"\n"), 0o644)
	}
	cc := filepath.Join(root, "proc/sys/net/ipv4/tcp_available_congestion_control")
	_ = os.WriteFile(cc, []byte("reno cubic bbr\n"), 0o644)
	_ = os.WriteFile(filepath.Join(root, "proc/meminfo"), []byte("MemTotal:       "+itoa(memKB)+" kB\nMemFree: 1 kB\n"), 0o644)
	_ = os.WriteFile(filepath.Join(root, "proc/swaps"), []byte("Filename\tType\tSize\tUsed\tPriority\n"+swaps), 0o644)
	_ = os.MkdirAll(filepath.Join(root, "etc"), 0o755)
	_ = os.WriteFile(filepath.Join(root, "etc/fstab"), []byte("UUID=abc / ext4 defaults 0 1\n"), 0o644)
	return root
}

func itoa(n int) string { b, _ := json.Marshal(n); return string(b) }

func readFile(t *testing.T, path string) string {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func TestNetworkApplyAndRevert(t *testing.T) {
	root := newRoot(t, 4<<20, "")
	h := &Helper{Root: root, Run: &fakeRunner{}}
	_ = h.ensureStatusDir()
	rec := record{}
	if it := h.network(context.Background(), &rec, true); it.State != protocol.ItemOn {
		t.Fatalf("%+v", it)
	}
	if got := strings.TrimSpace(readFile(t, h.procSys("net.ipv4.tcp_congestion_control"))); got != "bbr" {
		t.Fatal(got)
	}
	if !strings.Contains(readFile(t, filepath.Join(root, sysctlConf)), "net.core.default_qdisc = fq") {
		t.Fatal("sysctl conf not written")
	}
	// 再次应用不覆盖原值备份
	if h.network(context.Background(), &rec, true).State != protocol.ItemOn || rec.SysctlBackup["net.core.somaxconn"] != "orig-net.core.somaxconn" {
		t.Fatalf("%v", rec.SysctlBackup)
	}
	if it := h.network(context.Background(), &rec, false); it.State != protocol.ItemOff || it.Message != "" {
		t.Fatalf("%+v", it)
	}
	if got := strings.TrimSpace(readFile(t, h.procSys("net.core.somaxconn"))); got != "orig-net.core.somaxconn" {
		t.Fatal(got)
	}
	if _, err := os.Stat(filepath.Join(root, sysctlConf)); !os.IsNotExist(err) {
		t.Fatal("sysctl conf not removed")
	}
	if rec.SysctlBackup != nil {
		t.Fatal("backup not cleared")
	}
}

func TestNetworkWithoutBBR(t *testing.T) {
	root := newRoot(t, 4<<20, "")
	_ = os.WriteFile(filepath.Join(root, "proc/sys/net/ipv4/tcp_available_congestion_control"), []byte("reno cubic\n"), 0o644)
	h := &Helper{Root: root, Run: &fakeRunner{}}
	_ = h.ensureStatusDir()
	rec := record{}
	it := h.network(context.Background(), &rec, true)
	if it.State != protocol.ItemOn || !strings.Contains(it.Message, "bbr") {
		t.Fatalf("%+v", it)
	}
	if strings.Contains(readFile(t, filepath.Join(root, sysctlConf)), "tcp_congestion_control") {
		t.Fatal("bbr written although unavailable")
	}
}

func TestNetworkUnsupportedWithoutSysctl(t *testing.T) {
	root := t.TempDir()
	h := &Helper{Root: root, Run: &fakeRunner{}}
	_ = h.ensureStatusDir()
	rec := record{}
	if it := h.network(context.Background(), &rec, true); it.State != protocol.ItemUnsupported {
		t.Fatalf("%+v", it)
	}
}

func TestResourcesCreatesSwapOnSmallNodes(t *testing.T) {
	root := newRoot(t, 1<<20, "")
	run := &fakeRunner{responses: map[string]fakeResponse{
		"systemd-detect-virt --container": {out: "none\n", err: &ExitError{Code: 1}},
	}}
	h := &Helper{Root: root, Run: run}
	_ = h.ensureStatusDir()
	rec := record{}
	it := h.resources(context.Background(), &rec, true)
	if it.State != protocol.ItemOn || !strings.Contains(it.Message, "swapfile 1 GiB created") {
		t.Fatalf("%+v %v", it, run.calls)
	}
	for _, c := range []string{"fallocate -l 1073741824 " + swapfile, "mkswap " + swapfile, "swapon " + swapfile} {
		if !run.called(c) {
			t.Fatalf("missing %q in %v", c, run.calls)
		}
	}
	if !strings.Contains(readFile(t, filepath.Join(root, fstab)), swapfile+" none swap sw 0 0 # airnode") {
		t.Fatal("fstab not updated")
	}
	if !rec.Swapfile || !rec.Limits {
		t.Fatalf("%+v", rec)
	}
	// 还原：swapoff、移除 fstab 行与文件、移除 drop-in
	_ = os.WriteFile(filepath.Join(root, "proc/swaps"), []byte("Filename\n"+swapfile+" file 1 0 -2\n"), 0o644)
	if it := h.resources(context.Background(), &rec, false); it.State != protocol.ItemOff {
		t.Fatalf("%+v", it)
	}
	if !run.called("swapoff " + swapfile) {
		t.Fatal("swapoff not called")
	}
	if strings.Contains(readFile(t, filepath.Join(root, fstab)), "airnode") || !strings.Contains(readFile(t, filepath.Join(root, fstab)), "UUID=abc") {
		t.Fatal("fstab not restored")
	}
	for _, p := range []string{swapfile, limitsConf, systemdLimitsConf} {
		if _, err := os.Stat(filepath.Join(root, p)); !os.IsNotExist(err) {
			t.Fatalf("%s not removed", p)
		}
	}
}

func TestResourcesSkipsSwap(t *testing.T) {
	for name, tc := range map[string]struct {
		memKB int
		swaps string
		virt  string
		want  string
	}{
		"large memory": {memKB: 8 << 20, want: "memory > 2 GiB"},
		"has swap":     {memKB: 1 << 20, swaps: "/dev/sda2 partition 1 0 -2\n", want: "swap already present"},
		"container":    {memKB: 1 << 20, virt: "lxc", want: "container: lxc"},
	} {
		t.Run(name, func(t *testing.T) {
			root := newRoot(t, tc.memKB, tc.swaps)
			virt := fakeResponse{out: "none\n", err: &ExitError{Code: 1}}
			if tc.virt != "" {
				virt = fakeResponse{out: tc.virt + "\n"}
			}
			run := &fakeRunner{responses: map[string]fakeResponse{"systemd-detect-virt --container": virt}}
			h := &Helper{Root: root, Run: run}
			_ = h.ensureStatusDir()
			rec := record{}
			it := h.resources(context.Background(), &rec, true)
			if it.State != protocol.ItemOn || !strings.Contains(it.Message, tc.want) || rec.Swapfile {
				t.Fatalf("%+v", it)
			}
			if run.called("mkswap " + swapfile) {
				t.Fatal("created swap")
			}
		})
	}
}

func TestTimeSync(t *testing.T) {
	run := &fakeRunner{responses: map[string]fakeResponse{"systemctl is-active chronyd": {out: "active\n"}}}
	h := &Helper{Run: run}
	if it := h.timeSync(context.Background(), true); it.State != protocol.ItemOn || it.Message != "chrony" {
		t.Fatalf("%+v", it)
	}
	run = &fakeRunner{responses: map[string]fakeResponse{
		"systemctl is-active chronyd":                 {out: "inactive\n", err: &ExitError{Code: 3}},
		"systemctl is-active chrony":                  {out: "inactive\n", err: &ExitError{Code: 3}},
		"timedatectl show -p NTP --value":             {out: "yes\n"},
		"timedatectl show -p NTPSynchronized --value": {out: "yes\n"},
	}}
	h = &Helper{Run: run}
	if it := h.timeSync(context.Background(), true); it.State != protocol.ItemOn || it.Message != "systemd-timesyncd" {
		t.Fatalf("%+v", it)
	}
	if !run.called("timedatectl set-ntp true") {
		t.Fatal("ntp not enabled")
	}
	run = &fakeRunner{responses: map[string]fakeResponse{
		"timedatectl set-ntp true": {out: "Failed to set ntp: NTP not supported", err: &ExitError{Code: 1}},
	}}
	if it := (&Helper{Run: run}).timeSync(context.Background(), true); it.State != protocol.ItemUnsupported {
		t.Fatalf("%+v", it)
	}
	// 关闭时不做改动
	run = &fakeRunner{}
	if it := (&Helper{Run: run}).timeSync(context.Background(), false); it.State != protocol.ItemOff || len(run.calls) != 0 {
		t.Fatalf("%+v %v", it, run.calls)
	}
}

func TestUFW(t *testing.T) {
	run := &fakeRunner{responses: map[string]fakeResponse{
		"ufw status": {out: "Status: active\n"},
		"ufw show added": {out: "Added user rules (see 'ufw status' for running firewall):\n" +
			"ufw allow 22/tcp\nufw allow 8443/tcp\nufw allow 2053/tcp comment 'airnode'\nufw allow 443/udp comment 'airnode'\n"},
	}}
	h := &Helper{Run: run}
	rec := record{}
	d := validDesired()
	backend, it := h.firewall(context.Background(), &rec, d)
	if backend != protocol.FirewallUFW || it.State != protocol.ItemOn {
		t.Fatalf("%s %+v", backend, it)
	}
	// 443/tcp 新增；8443/tcp 已由管理员放行，不添加；443/udp 已存在；2053/tcp 不再需要，删除
	if !run.called("ufw allow 443/tcp comment airnode") || run.called("ufw allow 8443/tcp comment airnode") ||
		run.called("ufw allow 443/udp comment airnode") || !run.called("ufw delete allow 2053/tcp") {
		t.Fatalf("%v", run.calls)
	}
	// 从不删除管理员的规则
	for _, c := range run.calls {
		if c == "ufw delete allow 22/tcp" || c == "ufw delete allow 8443/tcp" {
			t.Fatalf("deleted admin rule: %v", run.calls)
		}
	}
	// 关闭防火墙联动：删除所有 airnode 规则
	run.calls = nil
	d.Tuning.Firewall = false
	if _, it := h.firewall(context.Background(), &rec, d); it.State != protocol.ItemOff {
		t.Fatalf("%+v", it)
	}
	if !run.called("ufw delete allow 2053/tcp") || !run.called("ufw delete allow 443/udp") || len(run.calls) != 4 {
		t.Fatalf("%v", run.calls)
	}
}

func TestFirewalld(t *testing.T) {
	notFound := fakeResponse{out: "no\n", err: &ExitError{Code: 1}}
	run := &fakeRunner{responses: map[string]fakeResponse{
		"ufw status":           {err: os.ErrNotExist},
		"firewall-cmd --state": {out: "running\n"},
		"firewall-cmd --permanent --get-services":                        {out: "ssh dhcpv6-client\n"},
		"firewall-cmd --permanent --service=airnode --get-ports":         {out: "\n"},
		"firewall-cmd --get-default-zone":                                {out: "public\n"},
		"firewall-cmd --permanent --zone=public --query-service=airnode": notFound,
	}}
	h := &Helper{Run: run}
	rec := record{}
	backend, it := h.firewall(context.Background(), &rec, validDesired())
	if backend != protocol.FirewallFirewalld || it.State != protocol.ItemOn {
		t.Fatalf("%s %+v %v", backend, it, run.calls)
	}
	for _, c := range []string{
		"firewall-cmd --permanent --new-service=airnode",
		"firewall-cmd --permanent --service=airnode --add-port=443/tcp",
		"firewall-cmd --permanent --service=airnode --add-port=8443/tcp",
		"firewall-cmd --permanent --service=airnode --add-port=443/udp",
		"firewall-cmd --permanent --zone=public --add-service=airnode",
		"firewall-cmd --reload",
	} {
		if !run.called(c) {
			t.Fatalf("missing %q in %v", c, run.calls)
		}
	}
	if rec.FirewalldZone != "public" {
		t.Fatal(rec.FirewalldZone)
	}
	// 默认 zone 从 public 变为 dmz：从旧 zone 移除并加入新 zone
	run.responses["firewall-cmd --permanent --get-services"] = fakeResponse{out: "ssh airnode\n"}
	run.responses["firewall-cmd --permanent --service=airnode --get-ports"] = fakeResponse{out: "443/tcp 8443/tcp 443/udp\n"}
	run.responses["firewall-cmd --get-default-zone"] = fakeResponse{out: "dmz\n"}
	run.responses["firewall-cmd --permanent --zone=public --query-service=airnode"] = fakeResponse{out: "yes\n"}
	run.responses["firewall-cmd --permanent --zone=dmz --query-service=airnode"] = notFound
	run.calls = nil
	if _, it := h.firewall(context.Background(), &rec, validDesired()); it.State != protocol.ItemOn {
		t.Fatalf("%+v %v", it, run.calls)
	}
	for _, c := range []string{
		"firewall-cmd --permanent --zone=public --remove-service=airnode",
		"firewall-cmd --permanent --zone=dmz --add-service=airnode",
		"firewall-cmd --reload",
	} {
		if !run.called(c) {
			t.Fatalf("missing %q in %v", c, run.calls)
		}
	}
	if rec.FirewalldZone != "dmz" {
		t.Fatalf("zone = %q, want dmz", rec.FirewalldZone)
	}
	// 关闭：从 zone 移除并删除 service
	run.responses["firewall-cmd --permanent --zone=dmz --query-service=airnode"] = fakeResponse{out: "yes\n"}
	run.calls = nil
	d := validDesired()
	d.Tuning.Firewall = false
	if _, it := h.firewall(context.Background(), &rec, d); it.State != protocol.ItemOff {
		t.Fatalf("%+v", it)
	}
	for _, c := range []string{
		"firewall-cmd --permanent --zone=dmz --remove-service=airnode",
		"firewall-cmd --permanent --delete-service=airnode",
		"firewall-cmd --reload",
	} {
		if !run.called(c) {
			t.Fatalf("missing %q in %v", c, run.calls)
		}
	}
}

const nftRulesetJSON = `{"nftables":[
 {"metainfo":{"version":"1.0.6"}},
 {"table":{"family":"inet","name":"filter","handle":1}},
 {"chain":{"family":"inet","table":"filter","name":"input","handle":1,"type":"filter","hook":"input","prio":0,"policy":"drop"}},
 {"chain":{"family":"inet","table":"filter","name":"forward","handle":2,"type":"filter","hook":"forward","prio":0,"policy":"drop"}},
 {"chain":{"family":"inet","table":"filter","name":"airnode","handle":5}},
 {"rule":{"family":"inet","table":"filter","chain":"input","handle":9,"comment":"airnode","expr":[]}},
 {"rule":{"family":"inet","table":"filter","chain":"input","handle":10,"expr":[]}},
 {"table":{"family":"ip","name":"legacy","handle":2}},
 {"chain":{"family":"ip","table":"legacy","name":"airnode","handle":3}},
 {"table":{"family":"inet","name":"airnode","handle":3}},
 {"chain":{"family":"inet","table":"airnode","name":"prerouting","handle":1,"type":"nat","hook":"prerouting","prio":-100,"policy":"accept"}}
]}`

func TestNftables(t *testing.T) {
	run := &fakeRunner{responses: map[string]fakeResponse{
		"ufw status":           {err: os.ErrNotExist},
		"firewall-cmd --state": {err: os.ErrNotExist},
		"nft -j list ruleset":  {out: nftRulesetJSON},
	}}
	h := &Helper{Run: run}
	backend, it := h.firewall(context.Background(), &record{}, validDesired())
	if backend != protocol.FirewallNftables || it.State != protocol.ItemOn {
		t.Fatalf("%s %+v", backend, it)
	}
	if len(run.stdins) != 1 {
		t.Fatalf("%v", run.stdins)
	}
	want := "delete rule inet filter input handle 9\n" +
		"flush chain ip legacy airnode\n" +
		"delete chain ip legacy airnode\n" +
		"flush chain inet filter airnode\n" +
		"add rule inet filter airnode tcp dport { 443, 8443 } accept\n" +
		"add rule inet filter airnode udp dport { 443 } accept\n" +
		"insert rule inet filter input jump airnode comment \"airnode\"\n"
	if run.stdins[0] != want {
		t.Fatalf("script:\n%s", run.stdins[0])
	}
	// 关闭：删除 jump 与 chain，不动管理员的其他规则
	run.stdins = nil
	d := validDesired()
	d.Tuning.Firewall = false
	if _, it := h.firewall(context.Background(), &record{}, d); it.State != protocol.ItemOff {
		t.Fatalf("%+v", it)
	}
	want = "delete rule inet filter input handle 9\n" +
		"flush chain inet filter airnode\n" +
		"delete chain inet filter airnode\n" +
		"flush chain ip legacy airnode\n" +
		"delete chain ip legacy airnode\n"
	if run.stdins[0] != want {
		t.Fatalf("script:\n%s", run.stdins[0])
	}
}

const dockerRulesetJSON = `{"nftables":[
 {"metainfo":{"version":"1.0.6"}},
 {"table":{"family":"ip","name":"filter","handle":1}},
 {"chain":{"family":"ip","table":"filter","name":"INPUT","handle":1,"type":"filter","hook":"input","prio":0,"policy":"accept"}},
 {"chain":{"family":"ip","table":"filter","name":"FORWARD","handle":2,"type":"filter","hook":"forward","prio":0,"policy":"drop"}},
 {"chain":{"family":"ip","table":"filter","name":"DOCKER","handle":3}},
 {"rule":{"family":"ip","table":"filter","chain":"FORWARD","handle":7,"expr":[]}}
]}`

func TestDockerHostIsNotModified(t *testing.T) {
	responses := func(ruleset string) map[string]fakeResponse {
		return map[string]fakeResponse{
			"ufw status":           {err: os.ErrNotExist},
			"firewall-cmd --state": {err: os.ErrNotExist},
			"nft -j list ruleset":  {out: ruleset},
		}
	}
	// iptables-nft 的 INPUT 默认放行且没有规则：视为没有防火墙，不写入任何规则
	run := &fakeRunner{responses: responses(dockerRulesetJSON)}
	backend, it := (&Helper{Run: run}).firewall(context.Background(), &record{}, validDesired())
	if backend != protocol.FirewallNone || it.State != protocol.ItemOn || len(run.stdins) != 0 {
		t.Fatalf("%s %+v %v", backend, it, run.stdins)
	}
	// INPUT 有规则：报告不支持，同样不写入
	withRules := strings.Replace(dockerRulesetJSON, `"chain":"FORWARD","handle":7`, `"chain":"INPUT","handle":7`, 1)
	run = &fakeRunner{responses: responses(withRules)}
	backend, it = (&Helper{Run: run}).firewall(context.Background(), &record{}, validDesired())
	if backend != protocol.FirewallIptables || it.State != protocol.ItemUnsupported || len(run.stdins) != 0 {
		t.Fatalf("%s %+v %v", backend, it, run.stdins)
	}
}

func TestNftablesSkipsWhenInSync(t *testing.T) {
	synced := `{"nftables":[
 {"chain":{"family":"inet","table":"filter","name":"input","handle":1,"type":"filter","hook":"input","prio":0,"policy":"drop"}},
 {"chain":{"family":"inet","table":"filter","name":"airnode","handle":5}},
 {"rule":{"family":"inet","table":"filter","chain":"input","handle":9,"comment":"airnode","expr":[]}},
 {"rule":{"family":"inet","table":"filter","chain":"airnode","handle":11,"expr":[]}},
 {"rule":{"family":"inet","table":"filter","chain":"airnode","handle":12,"expr":[]}}
]}`
	run := &fakeRunner{responses: map[string]fakeResponse{
		"ufw status":           {err: os.ErrNotExist},
		"firewall-cmd --state": {err: os.ErrNotExist},
		"nft -j list ruleset":  {out: synced},
	}}
	h := &Helper{Run: run}
	rec := record{}
	if _, it := h.firewall(context.Background(), &rec, validDesired()); it.State != protocol.ItemOn || len(run.stdins) != 1 {
		t.Fatalf("%+v %v", it, run.stdins)
	}
	// 再次执行（定时器）：规则未变，不再写入
	if _, it := h.firewall(context.Background(), &rec, validDesired()); it.State != protocol.ItemOn || len(run.stdins) != 1 {
		t.Fatalf("%+v %v", it, run.stdins)
	}
	// chain airnode 被清空但 jump 仍在：检测到不同步并重新写入
	run.responses["nft -j list ruleset"] = fakeResponse{out: `{"nftables":[
 {"chain":{"family":"inet","table":"filter","name":"input","handle":1,"type":"filter","hook":"input","prio":0,"policy":"drop"}},
 {"chain":{"family":"inet","table":"filter","name":"airnode","handle":5}},
 {"rule":{"family":"inet","table":"filter","chain":"input","handle":9,"comment":"airnode","expr":[]}}
]}`}
	if _, it := h.firewall(context.Background(), &rec, validDesired()); it.State != protocol.ItemOn || len(run.stdins) != 2 {
		t.Fatalf("%+v %v", it, run.stdins)
	}
	// 管理员重新加载规则后 jump 消失：重新写入
	run.responses["nft -j list ruleset"] = fakeResponse{out: `{"nftables":[
 {"chain":{"family":"inet","table":"filter","name":"input","handle":1,"type":"filter","hook":"input","prio":0,"policy":"drop"}}
]}`}
	if _, it := h.firewall(context.Background(), &rec, validDesired()); it.State != protocol.ItemOn || len(run.stdins) != 3 {
		t.Fatalf("%+v %v", it, run.stdins)
	}
	if !strings.Contains(run.stdins[2], "add chain inet filter airnode") {
		t.Fatal(run.stdins[2])
	}
}

func TestNoFirewall(t *testing.T) {
	run := &fakeRunner{responses: map[string]fakeResponse{
		"ufw status":           {out: "Status: inactive\n"},
		"firewall-cmd --state": {out: "not running\n", err: &ExitError{Code: 252}},
		"nft -j list ruleset":  {out: `{"nftables":[{"metainfo":{}}]}`},
	}}
	h := &Helper{Run: run}
	backend, it := h.firewall(context.Background(), &record{}, validDesired())
	if backend != protocol.FirewallNone || it.State != protocol.ItemOn || len(run.stdins) != 0 {
		t.Fatalf("%s %+v %v", backend, it, run.calls)
	}
	// 从不启用未启用的防火墙
	for _, c := range run.calls {
		if strings.HasPrefix(c, "ufw enable") || strings.Contains(c, "systemctl") {
			t.Fatalf("touched firewall: %v", run.calls)
		}
	}
}

func TestHops(t *testing.T) {
	run := &fakeRunner{}
	h := &Helper{Run: run}
	got, err := h.hops(context.Background(), validDesired().Hops)
	if err != nil || len(got) != 1 {
		t.Fatal(got, err)
	}
	want := "table inet airnode\ndelete table inet airnode\ntable inet airnode {\n\tchain prerouting {\n" +
		"\t\ttype nat hook prerouting priority dstnat; policy accept;\n\t\tudp dport 20000-30000 redirect to :443\n\t}\n}\n"
	if run.stdins[0] != want {
		t.Fatalf("%q", run.stdins[0])
	}
	// 没有端口跳跃且表不存在（或容器无 nf_tables）：跳过 nft -f - 不报错
	run = &fakeRunner{responses: map[string]fakeResponse{
		"nft list table inet airnode": {err: &ExitError{Code: 1, Output: "No such file or directory"}},
		"nft -f -":                    {err: &ExitError{Code: 1, Output: "Operation not permitted"}},
	}}
	if got, err := (&Helper{Run: run}).hops(context.Background(), nil); err != nil || got == nil || len(got) != 0 {
		t.Fatalf("empty hops without table: got=%v err=%v", got, err)
	}
	if run.called("nft -f -") {
		t.Fatalf("unexpected nft -f - when table absent: %v", run.calls)
	}
	// 没有端口跳跃：只删除表；没有 nft 时视为无需清理
	run = &fakeRunner{responses: map[string]fakeResponse{"nft -f -": {err: os.ErrNotExist}}}
	if got, err := (&Helper{Run: run}).hops(context.Background(), nil); err != nil || got == nil || len(got) != 0 {
		t.Fatal(got, err)
	}
	if got, err := (&Helper{Run: run}).hops(context.Background(), validDesired().Hops); err == nil || len(got) != 0 {
		t.Fatal("expected error without nft")
	}
}

func TestApplyWritesStatus(t *testing.T) {
	root := newRoot(t, 4<<20, "")
	desired := "/var/lib/airnode/helper/desired.json"
	_ = os.MkdirAll(filepath.Join(root, filepath.Dir(desired)), 0o755)
	d := validDesired()
	_ = os.WriteFile(filepath.Join(root, desired), d.Encode(), 0o644)
	run := &fakeRunner{responses: map[string]fakeResponse{
		"ufw status":                  {out: "Status: active\n"},
		"systemctl is-active chronyd": {out: "active\n"},
	}}
	h := &Helper{Root: root, DesiredPath: desired, Run: run}
	if err := h.Apply(context.Background()); err != nil {
		t.Fatal(err)
	}
	st, err := ReadStatus(filepath.Join(root, StatusDir, StatusFile))
	if err != nil {
		t.Fatal(err)
	}
	if st.Generation != 1 || st.FirewallBackend != protocol.FirewallUFW || st.Items.Network.State != protocol.ItemOn ||
		st.Items.TimeSync.State != protocol.ItemOn || len(st.Hops) != 1 || st.At == 0 {
		t.Fatalf("%+v", st)
	}
	info, _ := os.Stat(filepath.Join(root, StatusDir, StatusFile))
	if info.Mode().Perm() != 0o644 {
		t.Fatal(info.Mode())
	}
	info, _ = os.Stat(filepath.Join(root, StatusDir, recordFile))
	if info.Mode().Perm() != 0o600 {
		t.Fatal(info.Mode())
	}

	// 非法的期望状态：整体拒绝，状态中写明原因，不执行任何命令
	_ = os.WriteFile(filepath.Join(root, desired), []byte(`{"version":1,"tcpPorts":[99999]}`), 0o644)
	run.calls = nil
	if err := h.Apply(context.Background()); err != nil {
		t.Fatal(err)
	}
	st, _ = ReadStatus(filepath.Join(root, StatusDir, StatusFile))
	if st.Items.Firewall.State != protocol.ItemFailed || len(run.calls) != 0 {
		t.Fatalf("%+v %v", st, run.calls)
	}

	// 卸载：还原所有改动并删除 helper 目录
	if err := h.RevertAll(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, StatusDir)); !os.IsNotExist(err) {
		t.Fatal("status dir not removed")
	}
	if _, err := os.Stat(filepath.Join(root, sysctlConf)); !os.IsNotExist(err) {
		t.Fatal("sysctl conf not removed")
	}
}

func TestApplyWithoutDesiredDoesNothing(t *testing.T) {
	root := t.TempDir()
	run := &fakeRunner{}
	h := &Helper{Root: root, DesiredPath: "/var/lib/airnode/helper/desired.json", Run: run}
	if err := h.Apply(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(run.calls) != 0 {
		t.Fatal(run.calls)
	}
}

// sequenceRunner 对同一命令按调用次数返回不同结果，便于测试 swapon 首次失败后回退 dd 重试。
type sequenceRunner struct {
	fakeRunner
	seq map[string][]fakeResponse
}

func (r *sequenceRunner) Run(ctx context.Context, stdin []byte, name string, args ...string) (string, error) {
	cmd := strings.Join(append([]string{name}, args...), " ")
	if list := r.seq[cmd]; len(list) > 0 {
		r.calls = append(r.calls, cmd)
		resp := list[0]
		r.seq[cmd] = list[1:]
		return resp.out, resp.err
	}
	return r.fakeRunner.Run(ctx, stdin, name, args...)
}

func TestResourcesSwapFallocateFallbackAndCleanup(t *testing.T) {
	// 1. fallocate 成功但首次 swapon 失败（Btrfs/XFS）：回退到 dd 并重试 mkswap + swapon
	root := newRoot(t, 1<<20, "")
	run := &sequenceRunner{
		fakeRunner: fakeRunner{responses: map[string]fakeResponse{
			"systemd-detect-virt --container": {out: "none\n", err: &ExitError{Code: 1}},
		}},
		seq: map[string][]fakeResponse{
			"swapon " + swapfile: {{err: errors.New("Invalid argument")}, {}},
		},
	}
	h := &Helper{Root: root, Run: run}
	_ = h.ensureStatusDir()
	rec := record{}
	it := h.resources(context.Background(), &rec, true)
	if it.State != protocol.ItemOn || !rec.Swapfile {
		t.Fatalf("fallback failed: %+v calls=%v", it, run.calls)
	}
	if !run.called("dd if=/dev/zero of=" + swapfile + " bs=1M count=1024 status=none") {
		t.Fatalf("did not fall back to dd: %v", run.calls)
	}

	// 2. editFstab 在 swapon 成功后失败：必须先 swapoff 再删除 swapfile
	root2 := newRoot(t, 1<<20, "")
	// 把 /etc/fstab 替换成目录使 editFstab 失败
	_ = os.Remove(filepath.Join(root2, fstab))
	_ = os.Mkdir(filepath.Join(root2, fstab), 0o755)
	run2 := &fakeRunner{responses: map[string]fakeResponse{
		"systemd-detect-virt --container": {out: "none\n", err: &ExitError{Code: 1}},
	}}
	h2 := &Helper{Root: root2, Run: run2}
	_ = h2.ensureStatusDir()
	rec2 := record{}
	if it := h2.resources(context.Background(), &rec2, true); it.State != protocol.ItemFailed {
		t.Fatalf("expected failure when fstab fails: %+v", it)
	}
	if !run2.called("swapoff " + swapfile) {
		t.Fatalf("swapoff not called before removing swapfile: %v", run2.calls)
	}
	if _, err := os.Stat(filepath.Join(root2, swapfile)); !os.IsNotExist(err) {
		t.Fatalf("swapfile not removed on cleanup: %v", err)
	}

	// 3. swapfile 已存在（O_EXCL 失败）：不得误删已有文件
	root3 := newRoot(t, 1<<20, "")
	run3 := &fakeRunner{responses: map[string]fakeResponse{
		"systemd-detect-virt --container": {out: "none\n", err: &ExitError{Code: 1}},
	}}
	h3 := &Helper{Root: root3, Run: run3}
	_ = h3.ensureStatusDir()
	existing := filepath.Join(root3, swapfile)
	_ = os.WriteFile(existing, []byte("preexisting"), 0o600)
	rec3 := record{}
	if it := h3.resources(context.Background(), &rec3, true); it.State != protocol.ItemFailed {
		t.Fatalf("expected failure for preexisting swapfile: %+v", it)
	}
	if got := readFile(t, existing); got != "preexisting" {
		t.Fatalf("preexisting swapfile was modified/removed: %q", got)
	}
}

func TestCorruptRecordIsNotWiped(t *testing.T) {
	root := newRoot(t, 4<<20, "")
	desired := "/var/lib/airnode/helper/desired.json"
	_ = os.MkdirAll(filepath.Join(root, filepath.Dir(desired)), 0o755)
	_ = os.WriteFile(filepath.Join(root, desired), validDesired().Encode(), 0o644)
	h := &Helper{Root: root, DesiredPath: desired, Run: &fakeRunner{}}
	_ = h.ensureStatusDir()
	recPath := filepath.Join(h.statusDir(), recordFile)
	corruptContent := `{"sysctlBackup":`
	_ = os.WriteFile(recPath, []byte(corruptContent), 0o600)

	if err := h.Apply(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := readFile(t, recPath); got != corruptContent {
		t.Fatalf("corrupt record.json was overwritten: %q", got)
	}
	st, err := ReadStatus(filepath.Join(h.statusDir(), StatusFile))
	if err != nil {
		t.Fatal(err)
	}
	if st.Items.Network.State != protocol.ItemFailed || !strings.Contains(st.Items.Network.Message, "corrupt record.json") {
		t.Fatalf("expected corrupt record failure in status, got %+v", st)
	}
	if err := h.RevertAll(context.Background()); err == nil {
		t.Fatal("expected RevertAll to fail on corrupt record.json")
	}
}

func TestTailUTF8Safe(t *testing.T) {
	s := "测试错误信息：多字节字符截断验证"
	got := tail(s, 7)
	if !utf8.ValidString(got) {
		t.Fatalf("invalid UTF-8: %q", got)
	}
	if !strings.HasPrefix(got, "…") {
		t.Fatalf("expected ellipsis prefix: %q", got)
	}
}
