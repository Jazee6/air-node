package helper

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/Jazee6/air-node/agent/internal/protocol"
)

// 防火墙联动（architecture §7.8）：只增删带 airnode 标记的规则，从不启用未启用的防火墙、
// 从不改动管理员自己的规则。检测顺序：ufw（active）→ firewalld（running）→ 原生 nftables 的 input
// base chain → iptables-nft 的 INPUT（例如 Docker 主机；不改动，报告不支持）→ 无防火墙。

const (
	mark = "airnode"
	// nftChain 是在管理员已有的表中创建的 AirNode chain
	nftChain = "airnode"
	// hopTable 是端口跳跃转发使用的独立表（inet airnode）
	hopTable = "airnode"
)

type portSet struct{ tcp, udp []int }

func (p portSet) list() []string {
	var out []string
	for _, port := range p.tcp {
		out = append(out, strconv.Itoa(port)+"/tcp")
	}
	for _, port := range p.udp {
		out = append(out, strconv.Itoa(port)+"/udp")
	}
	return out
}

func (h *Helper) detectFirewall(ctx context.Context) (string, *nftRuleset) {
	if out, err := h.Run.Run(ctx, nil, "ufw", "status"); err == nil && strings.Contains(out, "Status: active") {
		return protocol.FirewallUFW, nil
	}
	if out, err := h.Run.Run(ctx, nil, "firewall-cmd", "--state"); err == nil && strings.TrimSpace(out) == "running" {
		return protocol.FirewallFirewalld, nil
	}
	rs, err := h.nftRuleset(ctx)
	if err != nil {
		return protocol.FirewallNone, nil
	}
	if len(rs.inputChains()) > 0 {
		return protocol.FirewallNftables, rs
	}
	if rs.iptablesFiltering() {
		return protocol.FirewallIptables, rs
	}
	return protocol.FirewallNone, rs
}

func (h *Helper) firewall(ctx context.Context, rec *record, d Desired) (string, protocol.HelperItem) {
	backend, rs := h.detectFirewall(ctx)
	want := portSet{tcp: d.TCPPorts, udp: d.UDPPorts}
	if !d.Tuning.Firewall {
		want = portSet{}
	}
	var err error
	switch backend {
	case protocol.FirewallUFW:
		err = h.syncUFW(ctx, want)
	case protocol.FirewallFirewalld:
		err = h.syncFirewalld(ctx, rec, want)
	case protocol.FirewallNftables:
		err = h.syncNft(ctx, rec, rs, want)
	case protocol.FirewallIptables:
		// iptables-nft 的表不能加入原生 nftables 规则（iptables 会无法解析，Docker 等随之出错）：不改动
		err = h.syncNft(ctx, rec, rs, portSet{})
		if err == nil && d.Tuning.Firewall {
			return backend, unsupported("iptables rules found (e.g. Docker or iptables-persistent); AirNode does not modify them, open the inbound ports manually")
		}
	default:
		// 没有防火墙：清理此前可能留下的 nftables chain（例如管理员已停用防火墙）
		if rs != nil {
			err = h.syncNft(ctx, rec, rs, portSet{})
		}
	}
	if err != nil {
		return backend, failed(err)
	}
	if !d.Tuning.Firewall {
		return backend, off()
	}
	if backend == protocol.FirewallNone {
		return backend, on("no ufw, firewalld or nftables firewall detected")
	}
	return backend, on(backend)
}

// ---------------- ufw ----------------

// ufw show added 的一行：ufw allow 443/tcp [comment 'airnode']
var ufwRule = regexp.MustCompile(`^ufw allow (\d+)/(tcp|udp)( comment '([^']*)')?$`)

func (h *Helper) syncUFW(ctx context.Context, want portSet) error {
	out, err := h.Run.Run(ctx, nil, "ufw", "show", "added")
	if err != nil {
		return fmt.Errorf("ufw show added: %w", err)
	}
	ours := map[string]bool{}
	admin := map[string]bool{}
	for _, line := range strings.Split(out, "\n") {
		m := ufwRule.FindStringSubmatch(strings.TrimSpace(line))
		if m == nil {
			continue
		}
		key := m[1] + "/" + m[2]
		if m[4] == mark {
			ours[key] = true
		} else {
			admin[key] = true
		}
	}
	wanted := want.list()
	for _, key := range wanted {
		// 管理员已放行的端口不再添加：否则 ufw 会把 airnode 注释加到管理员的规则上
		if ours[key] || admin[key] {
			continue
		}
		if _, err := h.Run.Run(ctx, nil, "ufw", "allow", key, "comment", mark); err != nil {
			return fmt.Errorf("ufw allow %s: %w", key, err)
		}
	}
	for key := range ours {
		if slices.Contains(wanted, key) {
			continue
		}
		if _, err := h.Run.Run(ctx, nil, "ufw", "delete", "allow", key); err != nil {
			return fmt.Errorf("ufw delete allow %s: %w", key, err)
		}
	}
	return nil
}

// ---------------- firewalld ----------------

func (h *Helper) firewalldQuery(ctx context.Context, args ...string) (bool, error) {
	out, err := h.Run.Run(ctx, nil, "firewall-cmd", args...)
	var exit *ExitError
	if errors.As(err, &exit) && exit.Code == 1 {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return strings.TrimSpace(out) == "yes", nil
}

func (h *Helper) syncFirewalld(ctx context.Context, rec *record, want portSet) error {
	fw := func(args ...string) (string, error) { return h.Run.Run(ctx, nil, "firewall-cmd", args...) }
	services, err := fw("--permanent", "--get-services")
	if err != nil {
		return fmt.Errorf("firewall-cmd --get-services: %w", err)
	}
	exists := slices.Contains(strings.Fields(services), mark)
	wanted := want.list()
	changed := false
	if len(wanted) == 0 {
		if !exists {
			rec.FirewalldZone = ""
			return nil
		}
		var zones []string
		if rec.FirewalldZone != "" && validZone.MatchString(rec.FirewalldZone) {
			zones = append(zones, rec.FirewalldZone)
		}
		if z, err := fw("--get-default-zone"); err == nil {
			z = strings.TrimSpace(z)
			if validZone.MatchString(z) && !slices.Contains(zones, z) {
				zones = append(zones, z)
			}
		}
		for _, zone := range zones {
			if in, _ := h.firewalldQuery(ctx, "--permanent", "--zone="+zone, "--query-service="+mark); in {
				if _, err := fw("--permanent", "--zone="+zone, "--remove-service="+mark); err != nil {
					return err
				}
			}
		}
		if _, err := fw("--permanent", "--delete-service="+mark); err != nil {
			return err
		}
		rec.FirewalldZone = ""
		_, err := fw("--reload")
		return err
	}
	if !exists {
		if _, err := fw("--permanent", "--new-service="+mark); err != nil {
			return err
		}
		changed = true
	}
	current, err := fw("--permanent", "--service="+mark, "--get-ports")
	if err != nil {
		return err
	}
	have := strings.Fields(current)
	for _, p := range wanted {
		if !slices.Contains(have, p) {
			if _, err := fw("--permanent", "--service="+mark, "--add-port="+p); err != nil {
				return err
			}
			changed = true
		}
	}
	for _, p := range have {
		if !slices.Contains(wanted, p) {
			if _, err := fw("--permanent", "--service="+mark, "--remove-port="+p); err != nil {
				return err
			}
			changed = true
		}
	}
	zoneOut, err := fw("--get-default-zone")
	if err != nil {
		return err
	}
	zone := strings.TrimSpace(zoneOut)
	if !validZone.MatchString(zone) {
		return fmt.Errorf("unexpected default zone %q", zone)
	}
	if oldZone := rec.FirewalldZone; oldZone != "" && oldZone != zone && validZone.MatchString(oldZone) {
		if in, err := h.firewalldQuery(ctx, "--permanent", "--zone="+oldZone, "--query-service="+mark); err == nil && in {
			if _, err := fw("--permanent", "--zone="+oldZone, "--remove-service="+mark); err != nil {
				return err
			}
			changed = true
		}
	}
	if in, err := h.firewalldQuery(ctx, "--permanent", "--zone="+zone, "--query-service="+mark); err != nil {
		return err
	} else if !in {
		if _, err := fw("--permanent", "--zone="+zone, "--add-service="+mark); err != nil {
			return err
		}
		changed = true
	}
	rec.FirewalldZone = zone
	if !changed {
		// 永久配置未变：确认运行时也已生效（例如管理员执行过不带 --permanent 的修改）
		if in, _ := h.firewalldQuery(ctx, "--zone="+zone, "--query-service="+mark); in {
			return nil
		}
	}
	_, err = fw("--reload")
	return err
}

var validZone = regexp.MustCompile(`^[A-Za-z0-9_-]{1,32}$`)

// ---------------- nftables ----------------

type nftRuleset struct {
	chains []nftChainInfo
	rules  []nftRule
}

type nftChainInfo struct {
	Family string `json:"family"`
	Table  string `json:"table"`
	Name   string `json:"name"`
	Hook   string `json:"hook"`
	Type   string `json:"type"`
	Policy string `json:"policy"`
}

// iptablesChain 报告是否是 iptables-nft 创建的 chain（ip/ip6 族、大写名称，如 filter INPUT）
func (c nftChainInfo) iptablesChain() bool {
	return (c.Family == "ip" || c.Family == "ip6") && c.Name != "" && strings.ToUpper(c.Name) == c.Name
}

type nftRule struct {
	Family  string `json:"family"`
	Table   string `json:"table"`
	Chain   string `json:"chain"`
	Handle  int64  `json:"handle"`
	Comment string `json:"comment"`
}

func (h *Helper) nftRuleset(ctx context.Context) (*nftRuleset, error) {
	out, err := h.Run.Run(ctx, nil, "nft", "-j", "list", "ruleset")
	if err != nil {
		return nil, err
	}
	return parseNftRuleset([]byte(out))
}

func parseNftRuleset(raw []byte) (*nftRuleset, error) {
	var doc struct {
		Nftables []map[string]json.RawMessage `json:"nftables"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, fmt.Errorf("parse nft ruleset: %w", err)
	}
	rs := &nftRuleset{}
	for _, item := range doc.Nftables {
		if c, ok := item["chain"]; ok {
			var ch nftChainInfo
			if json.Unmarshal(c, &ch) == nil {
				rs.chains = append(rs.chains, ch)
			}
		}
		if r, ok := item["rule"]; ok {
			var rule nftRule
			if json.Unmarshal(r, &rule) == nil {
				rs.rules = append(rs.rules, rule)
			}
		}
	}
	return rs, nil
}

var nftName = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,64}$`)

func nftFamilyOK(f string) bool { return f == "inet" || f == "ip" || f == "ip6" }

// inputChains 返回管理员已有的原生 nftables filter input base chain（不含 AirNode 自己的表与 iptables-nft 的表）
func (rs *nftRuleset) inputChains() []nftChainInfo {
	var out []nftChainInfo
	for _, c := range rs.chains {
		if c.Hook == "input" && c.Type == "filter" && nftFamilyOK(c.Family) && c.Table != hopTable &&
			!rs.iptablesTable(c.Family, c.Table) && nftName.MatchString(c.Table) && nftName.MatchString(c.Name) {
			out = append(out, c)
		}
	}
	return out
}

// iptablesTable 报告表是否由 iptables-nft 管理（含大写名称的 chain）
func (rs *nftRuleset) iptablesTable(family, table string) bool {
	for _, c := range rs.chains {
		if c.Family == family && c.Table == table && c.iptablesChain() {
			return true
		}
	}
	return false
}

// iptablesFiltering 报告 iptables-nft 的 INPUT 是否会拦截流量（默认 drop 或有规则）
func (rs *nftRuleset) iptablesFiltering() bool {
	for _, c := range rs.chains {
		if c.Hook != "input" || c.Type != "filter" || !rs.iptablesTable(c.Family, c.Table) {
			continue
		}
		if c.Policy == "drop" {
			return true
		}
		for _, r := range rs.rules {
			if r.Family == c.Family && r.Table == c.Table && r.Chain == c.Name {
				return true
			}
		}
	}
	return false
}

func (rs *nftRuleset) hasChain(family, table, name string) bool {
	for _, c := range rs.chains {
		if c.Family == family && c.Table == table && c.Name == name {
			return true
		}
	}
	return false
}

func joinPorts(ports []int) string {
	s := make([]string, len(ports))
	for i, p := range ports {
		s[i] = strconv.Itoa(p)
	}
	return strings.Join(s, ", ")
}

// syncNft 在每个有 input base chain 的表中维护 AirNode chain，并在 base chain 顶部插入一条带标记的 jump
// （多条 base chain 的 accept 互不豁免，不能只建一个独立的表）。want 为空时删除这些规则与 chain。
// 规则已与期望一致时不做改动（helper 会被定时器周期性执行）。
func (h *Helper) syncNft(ctx context.Context, rec *record, rs *nftRuleset, want portSet) error {
	empty := len(want.tcp) == 0 && len(want.udp) == 0
	fingerprint := nftFingerprint(rs, want)
	if fingerprint != "" && rec.Nft == fingerprint && rs.inSync(want) {
		return nil
	}
	var script strings.Builder
	type tableKey struct{ family, table string }
	tables := map[tableKey]bool{}
	for _, c := range rs.inputChains() {
		tables[tableKey{c.Family, c.Table}] = true
	}
	// 删除旧的 jump：存在于任何 base chain 中、带 airnode 注释的规则
	for _, r := range rs.rules {
		if r.Comment == mark && r.Table != hopTable && nftFamilyOK(r.Family) &&
			nftName.MatchString(r.Table) && nftName.MatchString(r.Chain) && r.Chain != nftChain {
			fmt.Fprintf(&script, "delete rule %s %s %s handle %d\n", r.Family, r.Table, r.Chain, r.Handle)
		}
	}
	// 删除不再有 input chain 的表中遗留的 AirNode chain（先 flush 再 delete，兼容旧版 nftables/内核）
	for _, c := range rs.chains {
		if c.Name == nftChain && c.Table != hopTable && nftFamilyOK(c.Family) && nftName.MatchString(c.Table) &&
			(empty || !tables[tableKey{c.Family, c.Table}]) {
			fmt.Fprintf(&script, "flush chain %s %s %s\n", c.Family, c.Table, nftChain)
			fmt.Fprintf(&script, "delete chain %s %s %s\n", c.Family, c.Table, nftChain)
		}
	}
	if !empty {
		for t := range tables {
			if rs.hasChain(t.family, t.table, nftChain) {
				fmt.Fprintf(&script, "flush chain %s %s %s\n", t.family, t.table, nftChain)
			} else {
				fmt.Fprintf(&script, "add chain %s %s %s\n", t.family, t.table, nftChain)
			}
			if len(want.tcp) > 0 {
				fmt.Fprintf(&script, "add rule %s %s %s tcp dport { %s } accept\n", t.family, t.table, nftChain, joinPorts(want.tcp))
			}
			if len(want.udp) > 0 {
				fmt.Fprintf(&script, "add rule %s %s %s udp dport { %s } accept\n", t.family, t.table, nftChain, joinPorts(want.udp))
			}
		}
		for _, c := range rs.inputChains() {
			fmt.Fprintf(&script, "insert rule %s %s %s jump %s comment %q\n", c.Family, c.Table, c.Name, nftChain, mark)
		}
	}
	if script.Len() == 0 {
		return nil
	}
	// 一次 nft -f 原子执行：要么全部生效，要么都不生效
	if _, err := h.Run.Run(ctx, []byte(script.String()), "nft", "-f", "-"); err != nil {
		rec.Nft = ""
		return fmt.Errorf("nft: %w", err)
	}
	rec.Nft = fingerprint
	return nil
}

// nftFingerprint 描述期望的 nftables 规则：哪些 input chain、放行哪些端口；没有需要维护的规则时为空
func nftFingerprint(rs *nftRuleset, want portSet) string {
	if len(want.tcp) == 0 && len(want.udp) == 0 {
		return ""
	}
	var b strings.Builder
	for _, c := range rs.inputChains() {
		fmt.Fprintf(&b, "%s/%s/%s;", c.Family, c.Table, c.Name)
	}
	fmt.Fprintf(&b, "tcp=%s;udp=%s", joinPorts(want.tcp), joinPorts(want.udp))
	return b.String()
}

// inSync 报告每个 input chain 恰有一条 airnode jump，且对应的表中有 AirNode chain 及其期望数量的放行规则
// （管理员重新加载或清空 chain 后它们会消失，需要重新写入）
func (rs *nftRuleset) inSync(want portSet) bool {
	wantRules := 0
	if len(want.tcp) > 0 {
		wantRules++
	}
	if len(want.udp) > 0 {
		wantRules++
	}
	for _, c := range rs.inputChains() {
		jumps := 0
		chainRules := 0
		for _, r := range rs.rules {
			if r.Family != c.Family || r.Table != c.Table {
				continue
			}
			if r.Chain == c.Name && r.Comment == mark {
				jumps++
			} else if r.Chain == nftChain {
				chainRules++
			}
		}
		if jumps != 1 || !rs.hasChain(c.Family, c.Table, nftChain) || chainRules != wantRules {
			return false
		}
	}
	return true
}

// ---------------- 端口跳跃 ----------------

// hops 在独立的 inet airnode 表中把 UDP 范围转发（redirect）到 Hysteria2 入站端口。转发发生在
// prerouting，防火墙看到的是转发后的端口，因此只需放行入站端口本身。与防火墙开关无关：没有转发，
// 订阅中的端口跳跃就不能工作。
func (h *Helper) hops(ctx context.Context, hops []protocol.HopRule) ([]protocol.HopRule, error) {
	if len(hops) == 0 {
		// 没有端口跳跃且 inet airnode 表不存在（或容器无 nf_tables / 无 nft）时无需执行 nft -f，
		// 避免在无 nf_tables 的环境中持续报错
		if _, err := h.Run.Run(ctx, nil, "nft", "list", "table", "inet", hopTable); err != nil {
			return []protocol.HopRule{}, nil
		}
	}
	var script strings.Builder
	// 先确保表存在再删除：nft -f 中 delete 不存在的表会失败
	fmt.Fprintf(&script, "table inet %s\ndelete table inet %s\n", hopTable, hopTable)
	if len(hops) > 0 {
		fmt.Fprintf(&script, "table inet %s {\n\tchain prerouting {\n\t\ttype nat hook prerouting priority dstnat; policy accept;\n", hopTable)
		for _, r := range hops {
			fmt.Fprintf(&script, "\t\tudp dport %d-%d redirect to :%d\n", r.Start, r.End, r.Port)
		}
		script.WriteString("\t}\n}\n")
	}
	if _, err := h.Run.Run(ctx, []byte(script.String()), "nft", "-f", "-"); err != nil {
		if len(hops) == 0 {
			// 没有 nft（也就从未创建过转发）时无需清理
			var exit *ExitError
			if !errors.As(err, &exit) {
				return []protocol.HopRule{}, nil
			}
		}
		return []protocol.HopRule{}, fmt.Errorf("port hopping: %w", err)
	}
	if hops == nil {
		hops = []protocol.HopRule{}
	}
	return hops, nil
}
