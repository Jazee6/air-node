// Command airnode-agent 运行在节点上：
//
//	airnode-agent agent   常驻进程，以 airnode 用户运行，连接控制面并驱动 Xray
//	airnode-agent helper  root oneshot，由 systemd .path 单元触发，执行节点调优等特权操作（ADR-0006）
package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"syscall"

	"github.com/Jazee6/air-node/agent/internal/version"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	os.Exit(run(ctx, os.Args[1:], os.Stdout, os.Stderr))
}

var errNotImplemented = errors.New("not implemented yet")

func run(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		usage(stderr)
		return 2
	}
	var err error
	switch args[0] {
	case "agent":
		err = runAgent(ctx, args[1:])
	case "helper":
		err = runHelper(ctx, args[1:])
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
	if err != nil {
		fmt.Fprintf(stderr, "airnode-agent %s: %v\n", args[0], err)
		return 1
	}
	return 0
}

func usage(w io.Writer) {
	fmt.Fprint(w, `Usage: airnode-agent <command>

Commands:
  agent     run the node agent (unprivileged, long-running)
  helper    apply privileged node changes (root, oneshot)
  version   print version
`)
}

// runAgent 在 M1 中实现：接入、WebSocket 连接与 Xray 管理。
func runAgent(_ context.Context, _ []string) error { return errNotImplemented }

// runHelper 在 M5 中实现：校验 desired.json 并执行预定义动作。
func runHelper(_ context.Context, _ []string) error { return errNotImplemented }
