package xray

import (
	"context"
	"errors"
	"fmt"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/mem"
	"google.golang.org/protobuf/encoding/protowire"
)

// UserAPI 是对 Xray HandlerService 的最小依赖：在不重启 Xray 的前提下热增删入站用户。
type UserAPI interface {
	AddVlessUser(ctx context.Context, tag, email, id, flow string) error
	AddHysteriaUser(ctx context.Context, tag, email, auth string) error
	RemoveUser(ctx context.Context, tag, email string) error
}

// API 经 gRPC 调用本机 Xray 的 API 入站。
//
// 为避免把 xray-core 整个模块编进 Agent，这里用 protowire 手工编码用到的少量消息；
// 字段编号取自 xray-core v26.11.9 的 .proto（见各函数注释），由 XRAY_BIN 集成测试对真实 Xray 校验。
type API struct {
	conn *grpc.ClientConn
}

const (
	handlerService = "/xray.app.proxyman.command.HandlerService/"

	typeAddUser    = "xray.app.proxyman.command.AddUserOperation"
	typeRemoveUser = "xray.app.proxyman.command.RemoveUserOperation"
	typeVless      = "xray.proxy.vless.Account"
	typeHysteria   = "xray.proxy.hysteria.account.Account"

	apiTimeout = 5 * time.Second
)

// DialAPI 创建到 Xray API 的客户端；连接在首次调用时才建立。
func DialAPI(addr string) (*API, error) {
	conn, err := grpc.NewClient(addr,
		grpc.WithTransportCredentials(insecure.NewCredentials()),
		grpc.WithDefaultCallOptions(grpc.ForceCodecV2(rawCodec{})),
	)
	if err != nil {
		return nil, err
	}
	return &API{conn: conn}, nil
}

func (a *API) Close() error { return a.conn.Close() }

// invoke 调用完整方法名，例如 /xray.app.proxyman.command.HandlerService/AlterInbound
func (a *API) invoke(ctx context.Context, method string, req []byte) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, apiTimeout)
	defer cancel()
	var resp []byte
	if err := a.conn.Invoke(ctx, method, req, &resp); err != nil {
		return nil, err
	}
	return resp, nil
}

// AddVlessUser 向入站 tag 添加一个 VLESS 用户（level 0）。
func (a *API) AddVlessUser(ctx context.Context, tag, email, id, flow string) error {
	op := typedMessage(typeAddUser, addUserOperation(user(email, typedMessage(typeVless, vlessAccount(id, flow)))))
	if _, err := a.invoke(ctx, handlerService+"AlterInbound", alterInboundRequest(tag, op)); err != nil {
		return fmt.Errorf("add user %s to %s: %w", email, tag, err)
	}
	return nil
}

// AddHysteriaUser 向 Hysteria2 入站 tag 添加一个用户（level 0），auth 为其认证密码。
func (a *API) AddHysteriaUser(ctx context.Context, tag, email, auth string) error {
	op := typedMessage(typeAddUser, addUserOperation(user(email, typedMessage(typeHysteria, hysteriaAccount(auth)))))
	if _, err := a.invoke(ctx, handlerService+"AlterInbound", alterInboundRequest(tag, op)); err != nil {
		return fmt.Errorf("add user %s to %s: %w", email, tag, err)
	}
	return nil
}

// RemoveUser 从入站 tag 删除用户。已建立的连接不会被断开（docs/verification.md §2）。
func (a *API) RemoveUser(ctx context.Context, tag, email string) error {
	op := typedMessage(typeRemoveUser, removeUserOperation(email))
	if _, err := a.invoke(ctx, handlerService+"AlterInbound", alterInboundRequest(tag, op)); err != nil {
		return fmt.Errorf("remove user %s from %s: %w", email, tag, err)
	}
	return nil
}

// InboundUserEmails 返回入站 tag 上的全部用户 email（GetInboundUsers）。
func (a *API) InboundUserEmails(ctx context.Context, tag string) ([]string, error) {
	resp, err := a.invoke(ctx, handlerService+"GetInboundUsers", getInboundUserRequest(tag, ""))
	if err != nil {
		return nil, err
	}
	return parseUserEmails(resp)
}

// ---------------- 编码 ----------------

func appendString(b []byte, num protowire.Number, s string) []byte {
	if s == "" {
		return b
	}
	b = protowire.AppendTag(b, num, protowire.BytesType)
	return protowire.AppendString(b, s)
}

func appendMessage(b []byte, num protowire.Number, msg []byte) []byte {
	b = protowire.AppendTag(b, num, protowire.BytesType)
	return protowire.AppendBytes(b, msg)
}

// typedMessage: xray.common.serial.TypedMessage { string type = 1; bytes value = 2; }
func typedMessage(typ string, value []byte) []byte {
	b := appendString(nil, 1, typ)
	return appendMessage(b, 2, value)
}

// vlessAccount: xray.proxy.vless.Account { string id = 1; string flow = 2; }
// 入站用户的 encryption 必须为空（infra/conf/vless.go）。
func vlessAccount(id, flow string) []byte {
	b := appendString(nil, 1, id)
	return appendString(b, 2, flow)
}

// hysteriaAccount: xray.proxy.hysteria.account.Account { string auth = 1; }
func hysteriaAccount(auth string) []byte { return appendString(nil, 1, auth) }

// user: xray.common.protocol.User { uint32 level = 1; string email = 2; TypedMessage account = 3; }
// level 为 0，按 proto3 规则省略。
func user(email string, account []byte) []byte {
	b := appendString(nil, 2, email)
	return appendMessage(b, 3, account)
}

// addUserOperation: AddUserOperation { User user = 1; }
func addUserOperation(u []byte) []byte { return appendMessage(nil, 1, u) }

// removeUserOperation: RemoveUserOperation { string email = 1; }
func removeUserOperation(email string) []byte { return appendString(nil, 1, email) }

// alterInboundRequest: AlterInboundRequest { string tag = 1; TypedMessage operation = 2; }
func alterInboundRequest(tag string, op []byte) []byte {
	b := appendString(nil, 1, tag)
	return appendMessage(b, 2, op)
}

// getInboundUserRequest: GetInboundUserRequest { string tag = 1; string email = 2; }
func getInboundUserRequest(tag, email string) []byte {
	b := appendString(nil, 1, tag)
	return appendString(b, 2, email)
}

// parseUserEmails 解析 GetInboundUserResponse { repeated User users = 1; } 中各用户的 email。
func parseUserEmails(b []byte) ([]string, error) {
	var emails []string
	err := eachField(b, func(num protowire.Number, typ protowire.Type, v []byte) error {
		if num != 1 || typ != protowire.BytesType {
			return nil
		}
		return eachField(v, func(num protowire.Number, typ protowire.Type, v []byte) error {
			if num == 2 && typ == protowire.BytesType {
				emails = append(emails, string(v))
			}
			return nil
		})
	})
	return emails, err
}

// eachField 遍历消息的顶层字段；v 对 BytesType 是内容，其他类型为 nil。
func eachField(b []byte, fn func(protowire.Number, protowire.Type, []byte) error) error {
	for len(b) > 0 {
		num, typ, n := protowire.ConsumeTag(b)
		if n < 0 {
			return protowire.ParseError(n)
		}
		b = b[n:]
		var v []byte
		if typ == protowire.BytesType {
			var m int
			v, m = protowire.ConsumeBytes(b)
			if m < 0 {
				return protowire.ParseError(m)
			}
			n = m
		} else {
			n = protowire.ConsumeFieldValue(num, typ, b)
			if n < 0 {
				return protowire.ParseError(n)
			}
		}
		if err := fn(num, typ, v); err != nil {
			return err
		}
		b = b[n:]
	}
	return nil
}

// rawCodec 直接收发已编码的字节，内容类型仍为 application/grpc+proto。
type rawCodec struct{}

func (rawCodec) Name() string { return "proto" }

func (rawCodec) Marshal(v any) (mem.BufferSlice, error) {
	b, ok := v.([]byte)
	if !ok {
		return nil, errors.New("rawCodec: expected []byte")
	}
	return mem.BufferSlice{mem.SliceBuffer(b)}, nil
}

func (rawCodec) Unmarshal(data mem.BufferSlice, v any) error {
	p, ok := v.(*[]byte)
	if !ok {
		return errors.New("rawCodec: expected *[]byte")
	}
	*p = data.Materialize()
	return nil
}
