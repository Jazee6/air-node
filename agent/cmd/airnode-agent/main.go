// Command airnode-agent 运行在节点上：
//
//	airnode-agent enroll  用接入令牌登记本节点（由安装脚本以 airnode 用户调用）
//	airnode-agent agent   常驻进程，以 airnode 用户运行，连接控制面并驱动 Xray
//	airnode-agent helper  root oneshot，由 systemd .path 单元触发，执行节点调优等特权操作（ADR-0006）
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"github.com/Jazee6/air-node/agent/internal/agent"
	"github.com/Jazee6/air-node/agent/internal/diag"
	"github.com/Jazee6/air-node/agent/internal/enroll"
	"github.com/Jazee6/air-node/agent/internal/helper"
	"github.com/Jazee6/air-node/agent/internal/identity"
	"github.com/Jazee6/air-node/agent/internal/ledger"
	"github.com/Jazee6/air-node/agent/internal/nodetraffic"
	"github.com/Jazee6/air-node/agent/internal/protocol"
	"github.com/Jazee6/air-node/agent/internal/release"
	"github.com/Jazee6/air-node/agent/internal/tlscert"
	"github.com/Jazee6/air-node/agent/internal/version"
	"github.com/Jazee6/air-node/agent/internal/xray"
)

const defaultStateDir = "/var/lib/airnode"

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	os.Exit(run(ctx, os.Args[1:], os.Stdout, os.Stderr))
}

func run(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		usage(stderr)
		return 2
	}
	var err error
	switch args[0] {
	case "agent":
		err = runAgent(ctx, args[1:], stderr)
	case "enroll":
		err = runEnroll(ctx, args[1:], stdout, stderr)
	case "helper":
		err = runHelper(ctx, args[1:], stderr)
	case "version", "--version", "-v":
		fmt.Fprintln(stdout, version.String())
		return 0
	case "help", "--help", "-h":
		usage(stdout)
		return 0
	default:
		fmt.Fprintf(stderr, "unknown command %q\n\n", args[0])
		usage(stderr)
		return 2
	}
	if errors.Is(err, flag.ErrHelp) {
		return 2
	}
	if err != nil {
		fmt.Fprintf(stderr, "airnode-agent %s: %v\n", args[0], err)
		return 1
	}
	return 0
}

func usage(w io.Writer) {
	fmt.Fprint(w, `Usage: airnode-agent <command> [flags]

Commands:
  enroll    enroll this node with a one-time enrollment token
  agent     run the node agent (unprivileged, long-running)
  helper    apply node tuning, firewall and port hopping (root, oneshot)
  version   print version
`)
}

func runEnroll(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("enroll", flag.ContinueOnError)
	fs.SetOutput(stderr)
	server := fs.String("server", "", "control plane URL, e.g. https://airnode.example.com")
	token := fs.String("token", "", "one-time enrollment token")
	stateDir := fs.String("state-dir", defaultStateDir, "state directory")
	osName := fs.String("os", "", "OS name reported to the control plane (default: /etc/os-release)")
	tune := fs.Bool("tune", false, "apply node tuning after enrollment (set by the install script unless --no-tune)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *server == "" || *token == "" {
		return errors.New("--server and --token are required")
	}
	if *osName == "" {
		*osName = agent.OSName()
	}
	id, err := enroll.Run(ctx, enroll.Options{Server: *server, Token: *token, StateDir: *stateDir, OS: *osName, Tuning: *tune})
	if err != nil {
		return err
	}
	fmt.Fprintf(stdout, "enrolled as node %s\n", id.NodeID)
	return nil
}

func runAgent(ctx context.Context, args []string, stderr io.Writer) error {
	fs := flag.NewFlagSet("agent", flag.ContinueOnError)
	fs.SetOutput(stderr)
	stateDir := fs.String("state-dir", defaultStateDir, "state directory")
	xrayRelease := fs.String("xray-release-base", xray.DefaultReleaseBase, "base URL of Xray releases")
	if err := fs.Parse(args); err != nil {
		return err
	}
	id, err := identity.Load(*stateDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return errors.New("this node is not enrolled yet: run the install command from the AirNode admin UI")
		}
		return err
	}
	agentLogBuf := diag.NewRingBuffer(protocol.MaxDiagnosticLogBytes)
	log := slog.New(slog.NewTextHandler(io.MultiWriter(stderr, agentLogBuf), nil))
	log.Info("starting", "version", version.Version, "node", id.NodeID)
	// 启动时就准备好自签证书：首个 hello 即可上报，控制面据此生成订阅中的证书固定
	cert, err := tlscert.Ensure(filepath.Join(*stateDir, "tls"))
	if err != nil {
		return fmt.Errorf("self-signed certificate: %w", err)
	}
	certs := &tlscert.ACME{Dir: filepath.Join(*stateDir, "tls")}
	book, err := ledger.Open(filepath.Join(*stateDir, "ledger.db"))
	if err != nil {
		return fmt.Errorf("open usage ledger: %w", err)
	}
	// LIFO：先等待 Agent 退出并停止 Xray，最后再关闭本地账本，避免停机期间写盘竞争
	defer book.Close()
	log.Info("usage ledger opened", "epoch", book.Epoch())
	mgr := &xray.Manager{
		Installer:       &xray.Installer{Dir: filepath.Join(*stateDir, "xray"), ReleaseBase: *xrayRelease},
		ConfigPath:      filepath.Join(*stateDir, "xray-config.json"),
		Log:             log,
		Options:         xray.Options{SelfSignedCert: cert.CertFile, SelfSignedKey: cert.KeyFile},
		EnableDiagProbe: true,
		Certs:           certs,
	}
	defer mgr.Stop()
	a := &agent.Agent{
		ID: id, StateDir: *stateDir, Xray: mgr, Log: log, AgentLogs: agentLogBuf, Ledger: book, Traffic: mgr, Online: mgr,
		SelfSigned: &protocol.SelfSignedCertificate{PEM: cert.PEM, ServerName: cert.ServerName},
		CSR:        certs,

		HelperDesired: filepath.Join(*stateDir, helper.DesiredDir, helper.DesiredFile),
		HelperUpgrade: filepath.Join(*stateDir, helper.DesiredDir, helper.UpgradeFile),
		HelperStatus:  filepath.Join(helper.StatusDir, helper.StatusFile),

		NodeTraffic: nodetraffic.Open(filepath.Join(*stateDir, "node-traffic.json"), &nodetraffic.ProcMeter{}, log),
	}
	return a.Run(ctx)
}

// runHelper 是 root oneshot（ADR-0006）：由 airnode-helper.path 在 desired.json 变化时触发，开机时也执行一次
// （nftables 规则与端口跳跃转发不会持久化）。--revert-all 在卸载时还原所有改动。
func runHelper(ctx context.Context, args []string, stderr io.Writer) error {
	fs := flag.NewFlagSet("helper", flag.ContinueOnError)
	fs.SetOutput(stderr)
	stateDir := fs.String("state-dir", defaultStateDir, "agent state directory (desired.json is read from <state-dir>/helper)")
	revertAll := fs.Bool("revert-all", false, "revert all changes made by the helper (used by uninstall)")
	upgradeTo := fs.String("upgrade", "", "upgrade this binary to the given release now (manual run; normally requested from the admin UI)")
	releaseBase := fs.String("release-base", release.DefaultBase, "base URL of agent releases (https; <base>/<version>/manifest.json)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if os.Geteuid() != 0 {
		return errors.New("must run as root (it is started by airnode-helper.service)")
	}
	if !filepath.IsAbs(*stateDir) {
		return errors.New("--state-dir must be an absolute path")
	}
	bin, err := os.Executable()
	if err != nil {
		return err
	}
	if bin, err = filepath.EvalSymlinks(bin); err != nil {
		return err
	}
	h := &helper.Helper{
		Root:        "/",
		DesiredPath: filepath.Join(*stateDir, helper.DesiredDir, helper.DesiredFile),
		UpgradePath: filepath.Join(*stateDir, helper.DesiredDir, helper.UpgradeFile),
		Upgrader: &helper.Upgrader{
			Binary:         bin,
			CurrentVersion: version.Version,
			ReleaseBase:    *releaseBase,
			HealthDelay:    15 * time.Second,
		},
		Run: helper.ExecRunner{},
		Log: slog.New(slog.NewTextHandler(stderr, nil)),
	}
	if *revertAll {
		return h.RevertAll(ctx)
	}
	if *upgradeTo != "" {
		res := h.Upgrader.Install(ctx, h.Run, *upgradeTo)
		if res.State != protocol.UpgradeSucceeded {
			return fmt.Errorf("upgrade %s: %s", res.State, res.Message)
		}
		fmt.Fprintln(stderr, "upgraded to", *upgradeTo)
		return nil
	}
	return h.Apply(ctx)
}
