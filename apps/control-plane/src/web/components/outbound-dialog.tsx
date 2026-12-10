import { isLoopbackHost, parseWireGuardConfig } from "@airnode/domain";
import { useForm } from "@tanstack/react-form";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CircleHelpIcon } from "lucide-react";
import { useRef, useState } from "react";
import * as v from "valibot";
import {
  ResponsiveDialog,
  ResponsiveDialogBody,
  ResponsiveDialogCancel,
  ResponsiveDialogFooter,
} from "@/components/responsive-dialog";
import { Button } from "@/components/ui/button";
import { Field, FieldContent, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { ApiError, api, unwrap } from "@/lib/api";
import { inboundKindLabel } from "@/lib/nodes";
import { type OutboundItem, chainTargetsQuery, formatCycleError, outboundTypeLabel } from "@/lib/outbounds";
import { m } from "@/paraglide/messages.js";
import type { InboundKind } from "../../shared/inbounds.ts";
import {
  IP_PREFERENCES,
  type IpPreference,
  OUTBOUND_TYPES,
  type OutboundCreateInput,
  type OutboundType,
  type OutboundUpdateInput,
} from "../../shared/outbounds.ts";

type FormValues = {
  name: string;
  type: OutboundType;
  // wireguard
  secretKey: string;
  peerPublicKey: string;
  endpoint: string;
  localAddresses: string;
  reserved: string;
  mtu: string;
  // socks / http / external_*
  address: string;
  port: string;
  username: string;
  password: string;
  clearPassword: boolean;
  // http tls
  tls: boolean;
  serverName: string;
  pinnedPeerCertSha256: string;
  // managed_chain
  targetNodeId: string;
  targetInboundId: string;
  ipPreference: IpPreference;
  useCdn: boolean;
  // external_vless
  uuid: string;
  flow: string;
  vlessTransport: "raw" | "xhttp" | "ws";
  vlessPath: string;
  vlessHost: string;
  vlessMode: "auto" | "packet-up";
  vlessSecurity: "reality" | "tls";
  vlessPublicKey: string;
  vlessShortId: string;
  fingerprint: string;
  // external_hysteria2
  auth: string;
};

function initialValues(outbound?: OutboundItem): FormValues {
  const base: FormValues = {
    name: outbound?.name ?? "",
    type: outbound?.type ?? "wireguard",
    secretKey: "",
    peerPublicKey: "",
    endpoint: "",
    localAddresses: "",
    reserved: "",
    mtu: "1280",
    address: "",
    port: "1080",
    username: "",
    password: "",
    clearPassword: false,
    tls: false,
    serverName: "",
    pinnedPeerCertSha256: "",
    targetNodeId: outbound?.targetNodeId ?? "",
    targetInboundId: outbound?.targetInboundId ?? "",
    ipPreference: "auto",
    useCdn: false,
    uuid: "",
    flow: "",
    vlessTransport: "raw",
    vlessPath: "/",
    vlessHost: "",
    vlessMode: "auto",
    vlessSecurity: "reality",
    vlessPublicKey: "",
    vlessShortId: "",
    fingerprint: "chrome",
    auth: "",
  };
  if (!outbound) return base;
  const c = outbound.config as Record<string, any>;
  switch (outbound.type) {
    case "wireguard":
      return {
        ...base,
        peerPublicKey: c.peerPublicKey ?? "",
        endpoint: c.endpoint ?? "",
        localAddresses: Array.isArray(c.localAddresses) ? c.localAddresses.join("\n") : "",
        reserved: Array.isArray(c.reserved) ? c.reserved.join(", ") : "",
        mtu: String(c.mtu ?? 1280),
      };
    case "socks":
      return {
        ...base,
        address: c.address ?? "",
        port: String(c.port ?? 1080),
        username: c.username ?? "",
      };
    case "http":
      return {
        ...base,
        address: c.address ?? "",
        port: String(c.port ?? 8080),
        username: c.username ?? "",
        tls: Boolean(c.tls),
        serverName: c.serverName ?? "",
        pinnedPeerCertSha256: c.pinnedPeerCertSha256 ?? "",
      };
    case "managed_chain":
      return {
        ...base,
        ipPreference: c.ipPreference ?? "auto",
        useCdn: Boolean(c.useCdn),
      };
    case "external_vless":
      return {
        ...base,
        address: c.address ?? "",
        port: String(c.port ?? 443),
        flow: c.flow ?? "",
        vlessTransport: c.transport?.type ?? "raw",
        vlessPath: c.transport?.path ?? "/",
        vlessHost: c.transport?.host ?? "",
        vlessMode: c.transport?.mode ?? "auto",
        vlessSecurity: c.security?.type ?? "reality",
        serverName: c.security?.serverName ?? "",
        vlessPublicKey: c.security?.publicKey ?? "",
        vlessShortId: c.security?.shortId ?? "",
        fingerprint: c.security?.fingerprint ?? "chrome",
        pinnedPeerCertSha256: c.security?.pinnedPeerCertSha256 ?? "",
      };
    case "external_hysteria2":
      return {
        ...base,
        address: c.address ?? "",
        port: String(c.port ?? 443),
        serverName: c.serverName ?? "",
        fingerprint: c.fingerprint ?? "chrome",
        pinnedPeerCertSha256: c.pinnedPeerCertSha256 ?? "",
      };
  }
}

function parseAddresses(raw: string): string[] {
  return raw
    .split(/[\r\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseReservedInput(raw: string): [number, number, number] | null | "invalid" {
  const s = raw
    .trim()
    .replace(/^\[|\]$/g, "")
    .trim();
  if (!s) return null;
  const parts = s.split(",").map((p) => p.trim());
  if (parts.length !== 3) return "invalid";
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return "invalid";
  return [nums[0]!, nums[1]!, nums[2]!];
}

function buildFormSchema(isEdit: boolean) {
  const portField = v.pipe(
    v.string(),
    v.trim(),
    v.regex(/^\d+$/, m.inbound_port_invalid()),
    v.check((s) => Number(s) >= 1 && Number(s) <= 65535, m.inbound_port_invalid()),
  );
  const optionalPin = v.pipe(
    v.string(),
    v.trim(),
    v.check((s) => s === "" || /^[0-9a-fA-F]{64}$/.test(s), m.outbound_cert_pin_invalid()),
  );
  return v.pipe(
    v.object({
      name: v.pipe(
        v.string(),
        v.trim(),
        v.nonEmpty(m.name_required()),
        v.maxLength(64, m.validation_max_length({ max: "64" })),
      ),
      type: v.picklist(OUTBOUND_TYPES),
      secretKey: v.string(),
      peerPublicKey: v.string(),
      endpoint: v.string(),
      localAddresses: v.string(),
      reserved: v.string(),
      mtu: v.string(),
      address: v.string(),
      port: v.string(),
      username: v.string(),
      password: v.string(),
      clearPassword: v.boolean(),
      tls: v.boolean(),
      serverName: v.string(),
      pinnedPeerCertSha256: v.string(),
      targetNodeId: v.string(),
      targetInboundId: v.string(),
      ipPreference: v.picklist(IP_PREFERENCES),
      useCdn: v.boolean(),
      uuid: v.string(),
      flow: v.string(),
      vlessTransport: v.picklist(["raw", "xhttp", "ws"]),
      vlessPath: v.string(),
      vlessHost: v.string(),
      vlessMode: v.picklist(["auto", "packet-up"]),
      vlessSecurity: v.picklist(["reality", "tls"]),
      vlessPublicKey: v.string(),
      vlessShortId: v.string(),
      fingerprint: v.string(),
      auth: v.string(),
    }),
    v.forward(
      v.check(
        (val) =>
          !(
            (val.type === "http" && val.tls) ||
            (val.type === "external_vless" && val.vlessSecurity === "tls") ||
            val.type === "external_hysteria2"
          ) || v.is(optionalPin, val.pinnedPeerCertSha256),
        m.outbound_cert_pin_invalid(),
      ),
      ["pinnedPeerCertSha256"],
    ),
    v.forward(
      v.check(
        (val) => val.type !== "wireguard" || isEdit || val.secretKey.trim().length > 0,
        m.outbound_secret_required(),
      ),
      ["secretKey"],
    ),
    v.forward(
      v.check((val) => val.type !== "wireguard" || val.peerPublicKey.trim().length > 0, m.outbound_secret_required()),
      ["peerPublicKey"],
    ),
    v.forward(
      v.check((val) => val.type !== "wireguard" || val.endpoint.trim().length > 0, m.validation_required()),
      ["endpoint"],
    ),
    v.forward(
      v.check(
        (val) => val.type !== "wireguard" || parseAddresses(val.localAddresses).length > 0,
        m.validation_required(),
      ),
      ["localAddresses"],
    ),
    v.forward(
      v.check(
        (val) => val.type !== "wireguard" || parseReservedInput(val.reserved) !== "invalid",
        m.outbound_wg_reserved_hint(),
      ),
      ["reserved"],
    ),
    v.forward(
      v.check(
        (val) =>
          val.type !== "wireguard" ||
          (/^\d+$/.test(val.mtu.trim()) && Number(val.mtu) >= 576 && Number(val.mtu) <= 65535),
        m.validation_invalid_number(),
      ),
      ["mtu"],
    ),
    v.forward(
      v.check(
        (val) =>
          (val.type !== "socks" &&
            val.type !== "http" &&
            val.type !== "external_vless" &&
            val.type !== "external_hysteria2") ||
          val.address.trim().length > 0,
        m.validation_required(),
      ),
      ["address"],
    ),
    v.forward(
      v.check(
        (val) =>
          (val.type !== "socks" &&
            val.type !== "http" &&
            val.type !== "external_vless" &&
            val.type !== "external_hysteria2") ||
          !isLoopbackHost(val.address),
        m.outbound_loopback_forbidden(),
      ),
      ["address"],
    ),
    v.forward(
      v.check(
        (val) =>
          (val.type !== "socks" &&
            val.type !== "http" &&
            val.type !== "external_vless" &&
            val.type !== "external_hysteria2") ||
          v.is(portField, val.port),
        m.inbound_port_invalid(),
      ),
      ["port"],
    ),
    v.forward(
      v.check((val) => val.type !== "managed_chain" || val.targetNodeId.length > 0, m.validation_required()),
      ["targetNodeId"],
    ),
    v.forward(
      v.check((val) => val.type !== "managed_chain" || val.targetInboundId.length > 0, m.validation_required()),
      ["targetInboundId"],
    ),
    v.forward(
      v.check(
        (val) => val.type !== "external_vless" || isEdit || val.uuid.trim().length > 0,
        m.outbound_secret_required(),
      ),
      ["uuid"],
    ),
    v.forward(
      v.check(
        (val) =>
          (val.type !== "external_vless" && val.type !== "external_hysteria2") || val.serverName.trim().length > 0,
        m.validation_required(),
      ),
      ["serverName"],
    ),
    v.forward(
      v.check(
        (val) =>
          val.type !== "external_vless" || val.vlessSecurity !== "reality" || val.vlessPublicKey.trim().length > 0,
        m.validation_required(),
      ),
      ["vlessPublicKey"],
    ),
    v.forward(
      v.check(
        (val) => val.type !== "external_hysteria2" || isEdit || val.auth.trim().length > 0,
        m.outbound_secret_required(),
      ),
      ["auth"],
    ),
  );
}

function toPayload(val: FormValues, isEdit: boolean): OutboundCreateInput | OutboundUpdateInput {
  const name = val.name.trim();
  const pin = val.pinnedPeerCertSha256.trim().toLowerCase() || null;
  switch (val.type) {
    case "wireguard": {
      const reserved = parseReservedInput(val.reserved);
      return {
        name,
        type: "wireguard",
        ...(val.secretKey.trim() ? { secretKey: val.secretKey.trim() } : isEdit ? {} : { secretKey: "" }),
        peerPublicKey: val.peerPublicKey.trim(),
        endpoint: val.endpoint.trim(),
        localAddresses: parseAddresses(val.localAddresses),
        reserved: reserved && reserved !== "invalid" ? reserved : null,
        mtu: Number(val.mtu.trim()) || 1280,
      } as OutboundCreateInput | OutboundUpdateInput;
    }
    case "socks":
      return {
        name,
        type: "socks",
        address: val.address.trim(),
        port: Number(val.port.trim()),
        ...(val.username.trim() ? { username: val.username.trim() } : {}),
        ...(val.password.trim() ? { password: val.password.trim() } : {}),
        ...(isEdit && val.clearPassword ? { clearPassword: true } : {}),
      };
    case "http":
      return {
        name,
        type: "http",
        address: val.address.trim(),
        port: Number(val.port.trim()),
        ...(val.username.trim() ? { username: val.username.trim() } : {}),
        ...(val.password.trim() ? { password: val.password.trim() } : {}),
        ...(isEdit && val.clearPassword ? { clearPassword: true } : {}),
        tls: val.tls,
        ...(val.serverName.trim() ? { serverName: val.serverName.trim() } : {}),
        pinnedPeerCertSha256: pin,
      };
    case "managed_chain":
      return {
        name,
        type: "managed_chain",
        targetNodeId: val.targetNodeId,
        targetInboundId: val.targetInboundId,
        ipPreference: val.ipPreference,
        useCdn: val.useCdn,
      };
    case "external_vless": {
      const transport =
        val.vlessTransport === "raw"
          ? ({ type: "raw" } as const)
          : val.vlessTransport === "xhttp"
            ? ({
                type: "xhttp",
                path: val.vlessPath.trim() || "/",
                ...(val.vlessHost.trim() ? { host: val.vlessHost.trim() } : {}),
                mode: val.vlessMode,
              } as const)
            : ({
                type: "ws",
                path: val.vlessPath.trim() || "/",
                ...(val.vlessHost.trim() ? { host: val.vlessHost.trim() } : {}),
              } as const);
      const security =
        val.vlessSecurity === "reality"
          ? ({
              type: "reality",
              serverName: val.serverName.trim(),
              publicKey: val.vlessPublicKey.trim(),
              ...(val.vlessShortId.trim() ? { shortId: val.vlessShortId.trim() } : {}),
              ...(val.fingerprint.trim() ? { fingerprint: val.fingerprint.trim() } : {}),
            } as const)
          : ({
              type: "tls",
              serverName: val.serverName.trim(),
              ...(val.fingerprint.trim() ? { fingerprint: val.fingerprint.trim() } : {}),
              ...(pin ? { pinnedPeerCertSha256: pin } : {}),
            } as const);
      return {
        name,
        type: "external_vless",
        address: val.address.trim(),
        port: Number(val.port.trim()),
        ...(val.uuid.trim() ? { uuid: val.uuid.trim() } : isEdit ? {} : { uuid: "" }),
        ...(val.flow.trim() ? { flow: val.flow.trim() } : {}),
        transport,
        security,
      } as OutboundCreateInput | OutboundUpdateInput;
    }
    case "external_hysteria2":
      return {
        name,
        type: "external_hysteria2",
        address: val.address.trim(),
        port: Number(val.port.trim()),
        ...(val.auth.trim() ? { auth: val.auth.trim() } : isEdit ? {} : { auth: "" }),
        serverName: val.serverName.trim(),
        ...(val.fingerprint.trim() ? { fingerprint: val.fingerprint.trim() } : {}),
        pinnedPeerCertSha256: pin,
      } as OutboundCreateInput | OutboundUpdateInput;
  }
}

export function OutboundDialog({
  outbound,
  open,
  onOpenChange,
}: {
  outbound?: OutboundItem;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const isEdit = Boolean(outbound);
  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange} title={isEdit ? m.outbound_edit() : m.outbound_add()}>
      <OutboundForm key={outbound?.id ?? "new"} outbound={outbound} onSaved={() => onOpenChange(false)} />
    </ResponsiveDialog>
  );
}

function OutboundForm({ outbound, onSaved }: { outbound?: OutboundItem; onSaved: () => void }) {
  const isEdit = Boolean(outbound);
  const queryClient = useQueryClient();
  const targets = useQuery(chainTargetsQuery);
  const [wgPaste, setWgPaste] = useState("");
  const [wgParseError, setWgParseError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const form = useForm({
    defaultValues: initialValues(outbound),
    validators: { onSubmit: buildFormSchema(isEdit) },
    onSubmit: async ({ value }) => {
      try {
        const payload = toPayload(value, isEdit);
        if (outbound) {
          await unwrap(
            api.admin.outbounds[":id"].$patch({ param: { id: outbound.id }, json: payload as OutboundUpdateInput }),
          );
          toast.add({ type: "success", title: m.outbound_updated() });
        } else {
          await unwrap(api.admin.outbounds.$post({ json: payload as OutboundCreateInput }));
          toast.add({ type: "success", title: m.outbound_created() });
        }
        await queryClient.invalidateQueries({ queryKey: ["admin"] });
        onSaved();
      } catch (error) {
        if (error instanceof ApiError && error.code === "routing_cycle") {
          toast.add({ type: "error", title: formatCycleError(error) });
          return;
        }
        toast.add({ type: "error", title: m.error_generic() });
      }
    },
  });

  const handleImportWg = () => {
    const res = parseWireGuardConfig(wgPaste);
    if (!res.ok) {
      setWgParseError(m.outbound_wg_import_failed({ error: res.error }));
      return;
    }
    setWgParseError(null);
    form.setFieldValue("secretKey", res.config.secretKey);
    form.setFieldValue("peerPublicKey", res.config.peerPublicKey);
    form.setFieldValue("endpoint", res.config.endpoint);
    form.setFieldValue("localAddresses", res.config.localAddresses.join("\n"));
    form.setFieldValue("mtu", String(res.config.mtu));
    if (res.config.reserved) {
      form.setFieldValue("reserved", res.config.reserved.join(", "));
    }
    if (!form.getFieldValue("name").trim()) {
      form.setFieldValue("name", "WARP");
    }
    toast.add({ type: "success", title: m.outbound_wg_import_ok() });
  };

  return (
    <form
      className="flex min-h-0 flex-1 flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        void form.handleSubmit();
      }}
    >
      <ResponsiveDialogBody ref={scrollRef}>
        <FieldGroup>
          <form.Field name="name">
            {(field) => {
              const invalid = !field.state.meta.isValid;
              return (
                <Field data-invalid={invalid}>
                  <FieldLabel htmlFor="outbound-name">{m.name()}</FieldLabel>
                  <Input
                    id="outbound-name"
                    value={field.state.value}
                    onChange={(e) => field.handleChange(e.target.value)}
                    aria-invalid={invalid}
                  />
                  {invalid && <FieldError errors={field.state.meta.errors} />}
                </Field>
              );
            }}
          </form.Field>

          <form.Field name="type">
            {(field) => (
              <Field>
                <FieldLabel>{m.outbound_type()}</FieldLabel>
                <Select
                  disabled={isEdit}
                  value={field.state.value}
                  onValueChange={(val) => {
                    const next = val as OutboundType;
                    field.handleChange(next);
                    if (next === "socks") form.setFieldValue("port", "1080");
                    else if (next === "http") form.setFieldValue("port", "8080");
                    else if (next === "external_vless" || next === "external_hysteria2")
                      form.setFieldValue("port", "443");
                    scrollRef.current?.scrollTo({ top: 0 });
                  }}
                >
                  <SelectTrigger className="w-full">
                    <SelectValue>{outboundTypeLabel(field.state.value)}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {OUTBOUND_TYPES.map((t) => (
                      <SelectItem key={t} value={t}>
                        {outboundTypeLabel(t)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            )}
          </form.Field>

          <form.Subscribe selector={(s) => s.values.type}>
            {(type) => {
              if (type === "wireguard") {
                return (
                  <>
                    <Field data-invalid={Boolean(wgParseError)}>
                      <div className="flex items-center justify-between gap-2">
                        <FieldLabel htmlFor="wg-paste">{m.outbound_wg_import_label()}</FieldLabel>
                        <Button type="button" variant="outline" size="xs" onClick={handleImportWg}>
                          {m.outbound_wg_import_action()}
                        </Button>
                      </div>
                      <Textarea
                        id="wg-paste"
                        rows={3}
                        className="font-mono text-xs"
                        placeholder={m.outbound_wg_import_placeholder()}
                        value={wgPaste}
                        onChange={(e) => setWgPaste(e.target.value)}
                      />
                      {wgParseError && <FieldError errors={[{ message: wgParseError }]} />}
                    </Field>
                    <form.Field name="secretKey">
                      {(field) => {
                        const invalid = !field.state.meta.isValid;
                        return (
                          <Field data-invalid={invalid}>
                            <FieldLabel htmlFor="wg-secret">{m.outbound_wg_secret_key()}</FieldLabel>
                            <Input
                              id="wg-secret"
                              type="password"
                              className="font-mono"
                              placeholder={isEdit ? m.outbound_secret_keep_placeholder() : ""}
                              value={field.state.value}
                              onChange={(e) => field.handleChange(e.target.value)}
                              aria-invalid={invalid}
                            />
                            {invalid && <FieldError errors={field.state.meta.errors} />}
                          </Field>
                        );
                      }}
                    </form.Field>
                    <form.Field name="peerPublicKey">
                      {(field) => {
                        const invalid = !field.state.meta.isValid;
                        return (
                          <Field data-invalid={invalid}>
                            <FieldLabel htmlFor="wg-pub">{m.outbound_wg_peer_public_key()}</FieldLabel>
                            <Input
                              id="wg-pub"
                              className="font-mono"
                              value={field.state.value}
                              onChange={(e) => field.handleChange(e.target.value)}
                              aria-invalid={invalid}
                            />
                            {invalid && <FieldError errors={field.state.meta.errors} />}
                          </Field>
                        );
                      }}
                    </form.Field>
                    <form.Field name="endpoint">
                      {(field) => {
                        const invalid = !field.state.meta.isValid;
                        return (
                          <Field data-invalid={invalid}>
                            <FieldLabel htmlFor="wg-endpoint">{m.outbound_wg_endpoint()}</FieldLabel>
                            <Input
                              id="wg-endpoint"
                              className="font-mono"
                              placeholder="engage.cloudflareclient.com:2408"
                              value={field.state.value}
                              onChange={(e) => field.handleChange(e.target.value)}
                              aria-invalid={invalid}
                            />
                            {invalid && <FieldError errors={field.state.meta.errors} />}
                          </Field>
                        );
                      }}
                    </form.Field>
                    <form.Field name="localAddresses">
                      {(field) => {
                        const invalid = !field.state.meta.isValid;
                        return (
                          <Field data-invalid={invalid}>
                            <FieldLabel htmlFor="wg-addrs">{m.outbound_wg_addresses()}</FieldLabel>
                            <Textarea
                              id="wg-addrs"
                              rows={2}
                              className="font-mono text-xs"
                              placeholder="172.16.0.2/32"
                              value={field.state.value}
                              onChange={(e) => field.handleChange(e.target.value)}
                              aria-invalid={invalid}
                            />
                            {invalid && <FieldError errors={field.state.meta.errors} />}
                          </Field>
                        );
                      }}
                    </form.Field>
                    <div className="grid grid-cols-2 gap-3">
                      <form.Field name="reserved">
                        {(field) => {
                          const invalid = !field.state.meta.isValid;
                          return (
                            <Field data-invalid={invalid}>
                              <div className="flex items-center gap-1.5">
                                <FieldLabel htmlFor="wg-reserved">{m.outbound_wg_reserved()}</FieldLabel>
                                <Tooltip>
                                  <TooltipTrigger
                                    render={
                                      <button
                                        type="button"
                                        aria-label={m.outbound_wg_reserved_hint()}
                                        className="inline-flex text-muted-foreground transition-colors hover:text-foreground"
                                      />
                                    }
                                  >
                                    <CircleHelpIcon className="size-3.5" />
                                  </TooltipTrigger>
                                  <TooltipContent>{m.outbound_wg_reserved_hint()}</TooltipContent>
                                </Tooltip>
                              </div>
                              <Input
                                id="wg-reserved"
                                className="font-mono"
                                placeholder="12, 34, 56"
                                value={field.state.value}
                                onChange={(e) => field.handleChange(e.target.value)}
                                aria-invalid={invalid}
                              />
                              {invalid && <FieldError errors={field.state.meta.errors} />}
                            </Field>
                          );
                        }}
                      </form.Field>
                      <form.Field name="mtu">
                        {(field) => {
                          const invalid = !field.state.meta.isValid;
                          return (
                            <Field data-invalid={invalid}>
                              <FieldLabel htmlFor="wg-mtu">{m.outbound_wg_mtu()}</FieldLabel>
                              <Input
                                id="wg-mtu"
                                className="font-mono"
                                value={field.state.value}
                                onChange={(e) => field.handleChange(e.target.value)}
                                aria-invalid={invalid}
                              />
                              {invalid && <FieldError errors={field.state.meta.errors} />}
                            </Field>
                          );
                        }}
                      </form.Field>
                    </div>
                  </>
                );
              }

              if (type === "socks" || type === "http") {
                const hasPw = Boolean((outbound?.config as Record<string, unknown> | undefined)?.hasPassword);
                return (
                  <>
                    <div className="grid grid-cols-3 gap-3">
                      <div className="col-span-2">
                        <form.Field name="address">
                          {(field) => {
                            const invalid = !field.state.meta.isValid;
                            return (
                              <Field data-invalid={invalid}>
                                <FieldLabel htmlFor="proxy-addr">{m.outbound_address()}</FieldLabel>
                                <Input
                                  id="proxy-addr"
                                  className="font-mono"
                                  value={field.state.value}
                                  onChange={(e) => field.handleChange(e.target.value)}
                                  aria-invalid={invalid}
                                />
                                {invalid && <FieldError errors={field.state.meta.errors} />}
                              </Field>
                            );
                          }}
                        </form.Field>
                      </div>
                      <form.Field name="port">
                        {(field) => {
                          const invalid = !field.state.meta.isValid;
                          return (
                            <Field data-invalid={invalid}>
                              <FieldLabel htmlFor="proxy-port">{m.outbound_port()}</FieldLabel>
                              <Input
                                id="proxy-port"
                                className="font-mono"
                                value={field.state.value}
                                onChange={(e) => field.handleChange(e.target.value)}
                                aria-invalid={invalid}
                              />
                              {invalid && <FieldError errors={field.state.meta.errors} />}
                            </Field>
                          );
                        }}
                      </form.Field>
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                      <form.Field name="username">
                        {(field) => (
                          <Field>
                            <FieldLabel htmlFor="proxy-user">{m.outbound_username()}</FieldLabel>
                            <Input
                              id="proxy-user"
                              value={field.state.value}
                              onChange={(e) => field.handleChange(e.target.value)}
                            />
                          </Field>
                        )}
                      </form.Field>
                      <form.Field name="password">
                        {(field) => (
                          <Field>
                            <FieldLabel htmlFor="proxy-pass">{m.outbound_password()}</FieldLabel>
                            <Input
                              id="proxy-pass"
                              type="password"
                              placeholder={isEdit && hasPw ? m.outbound_secret_keep_placeholder() : ""}
                              value={field.state.value}
                              onChange={(e) => field.handleChange(e.target.value)}
                            />
                          </Field>
                        )}
                      </form.Field>
                    </div>
                    {isEdit && hasPw && (
                      <form.Field name="clearPassword">
                        {(field) => (
                          <Field orientation="horizontal">
                            <FieldContent>
                              <FieldLabel htmlFor="proxy-clear-pw">{m.outbound_clear_password()}</FieldLabel>
                            </FieldContent>
                            <Switch
                              id="proxy-clear-pw"
                              checked={field.state.value}
                              onCheckedChange={(v) => field.handleChange(v)}
                            />
                          </Field>
                        )}
                      </form.Field>
                    )}
                    {type === "http" && (
                      <>
                        <form.Field name="tls">
                          {(field) => (
                            <Field orientation="horizontal">
                              <FieldContent>
                                <FieldLabel htmlFor="http-tls">{m.outbound_http_tls()}</FieldLabel>
                              </FieldContent>
                              <Switch
                                id="http-tls"
                                checked={field.state.value}
                                onCheckedChange={(v) => field.handleChange(v)}
                              />
                            </Field>
                          )}
                        </form.Field>
                        <form.Subscribe selector={(s) => s.values.tls}>
                          {(tls) =>
                            tls && (
                              <>
                                <form.Field name="serverName">
                                  {(field) => (
                                    <Field>
                                      <FieldLabel htmlFor="http-sni">{m.outbound_server_name()}</FieldLabel>
                                      <Input
                                        id="http-sni"
                                        className="font-mono"
                                        value={field.state.value}
                                        onChange={(e) => field.handleChange(e.target.value)}
                                      />
                                    </Field>
                                  )}
                                </form.Field>
                                <form.Field name="pinnedPeerCertSha256">
                                  {(field) => {
                                    const invalid = !field.state.meta.isValid;
                                    return (
                                      <Field data-invalid={invalid}>
                                        <FieldLabel htmlFor="http-pin">{m.outbound_cert_pin()}</FieldLabel>
                                        <Input
                                          id="http-pin"
                                          className="font-mono text-xs"
                                          value={field.state.value}
                                          onChange={(e) => field.handleChange(e.target.value)}
                                          aria-invalid={invalid}
                                        />
                                        {invalid && <FieldError errors={field.state.meta.errors} />}
                                      </Field>
                                    );
                                  }}
                                </form.Field>
                              </>
                            )
                          }
                        </form.Subscribe>
                      </>
                    )}
                  </>
                );
              }

              if (type === "managed_chain") {
                const nodes = targets.data ?? [];
                return (
                  <>
                    <form.Field name="targetNodeId">
                      {(field) => {
                        const invalid = !field.state.meta.isValid;
                        const selectedNode = nodes.find((n) => n.id === field.state.value);
                        return (
                          <Field data-invalid={invalid}>
                            <FieldLabel>{m.outbound_chain_target_node()}</FieldLabel>
                            <Select
                              value={field.state.value}
                              onValueChange={(val) => {
                                const nextNodeId = val ?? "";
                                field.handleChange(nextNodeId);
                                const nextNode = nodes.find((n) => n.id === nextNodeId);
                                form.setFieldValue("targetInboundId", nextNode?.inbounds[0]?.id ?? "");
                                if (!nextNode?.inbounds[0]?.cdn) form.setFieldValue("useCdn", false);
                              }}
                            >
                              <SelectTrigger className="w-full" aria-invalid={invalid}>
                                <SelectValue>{selectedNode?.name ?? m.outbound_chain_target_node()}</SelectValue>
                              </SelectTrigger>
                              <SelectContent>
                                {nodes.map((n) => (
                                  <SelectItem key={n.id} value={n.id}>
                                    {n.name}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                            {invalid && <FieldError errors={field.state.meta.errors} />}
                          </Field>
                        );
                      }}
                    </form.Field>

                    <form.Subscribe selector={(s) => s.values.targetNodeId}>
                      {(targetNodeId) => {
                        const node = nodes.find((n) => n.id === targetNodeId);
                        const inbounds = node?.inbounds ?? [];
                        return (
                          <form.Field name="targetInboundId">
                            {(field) => {
                              const invalid = !field.state.meta.isValid;
                              const cur = inbounds.find((i) => i.id === field.state.value);
                              return (
                                <>
                                  <Field data-invalid={invalid}>
                                    <FieldLabel>{m.outbound_chain_target_inbound()}</FieldLabel>
                                    <Select
                                      disabled={inbounds.length === 0}
                                      value={field.state.value}
                                      onValueChange={(val) => {
                                        field.handleChange(val ?? "");
                                        const picked = inbounds.find((i) => i.id === val);
                                        if (!picked?.cdn) form.setFieldValue("useCdn", false);
                                      }}
                                    >
                                      <SelectTrigger className="w-full" aria-invalid={invalid}>
                                        <SelectValue>
                                          {cur
                                            ? `${cur.name} (${inboundKindLabel(cur.kind as InboundKind)} · ${cur.port})`
                                            : inbounds.length === 0
                                              ? m.outbound_chain_no_inbounds()
                                              : m.outbound_chain_target_inbound()}
                                        </SelectValue>
                                      </SelectTrigger>
                                      <SelectContent>
                                        {inbounds.map((i) => (
                                          <SelectItem key={i.id} value={i.id}>
                                            {`${i.name} (${inboundKindLabel(i.kind as InboundKind)} · ${i.port})`}
                                          </SelectItem>
                                        ))}
                                      </SelectContent>
                                    </Select>
                                    {invalid && <FieldError errors={field.state.meta.errors} />}
                                  </Field>
                                  {cur?.cdn && (
                                    <form.Field name="useCdn">
                                      {(cdnField) => (
                                        <Field orientation="horizontal">
                                          <FieldContent>
                                            <FieldLabel htmlFor="chain-cdn">{m.outbound_chain_use_cdn()}</FieldLabel>
                                          </FieldContent>
                                          <Switch
                                            id="chain-cdn"
                                            checked={cdnField.state.value}
                                            onCheckedChange={(v) => cdnField.handleChange(v)}
                                          />
                                        </Field>
                                      )}
                                    </form.Field>
                                  )}
                                </>
                              );
                            }}
                          </form.Field>
                        );
                      }}
                    </form.Subscribe>

                    <form.Field name="ipPreference">
                      {(field) => (
                        <Field>
                          <FieldLabel>{m.outbound_chain_ip_preference()}</FieldLabel>
                          <Select
                            value={field.state.value}
                            onValueChange={(v) => field.handleChange(v as IpPreference)}
                          >
                            <SelectTrigger className="w-full">
                              <SelectValue>
                                {field.state.value === "auto"
                                  ? m.outbound_chain_ip_auto()
                                  : field.state.value.toUpperCase()}
                              </SelectValue>
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="auto">{m.outbound_chain_ip_auto()}</SelectItem>
                              <SelectItem value="ipv4">IPv4</SelectItem>
                              <SelectItem value="ipv6">IPv6</SelectItem>
                            </SelectContent>
                          </Select>
                        </Field>
                      )}
                    </form.Field>
                  </>
                );
              }

              if (type === "external_vless") {
                return (
                  <>
                    <div className="grid grid-cols-3 gap-3">
                      <div className="col-span-2">
                        <form.Field name="address">
                          {(field) => {
                            const invalid = !field.state.meta.isValid;
                            return (
                              <Field data-invalid={invalid}>
                                <FieldLabel htmlFor="vless-addr">{m.outbound_address()}</FieldLabel>
                                <Input
                                  id="vless-addr"
                                  className="font-mono"
                                  value={field.state.value}
                                  onChange={(e) => field.handleChange(e.target.value)}
                                  aria-invalid={invalid}
                                />
                                {invalid && <FieldError errors={field.state.meta.errors} />}
                              </Field>
                            );
                          }}
                        </form.Field>
                      </div>
                      <form.Field name="port">
                        {(field) => {
                          const invalid = !field.state.meta.isValid;
                          return (
                            <Field data-invalid={invalid}>
                              <FieldLabel htmlFor="vless-port">{m.outbound_port()}</FieldLabel>
                              <Input
                                id="vless-port"
                                className="font-mono"
                                value={field.state.value}
                                onChange={(e) => field.handleChange(e.target.value)}
                                aria-invalid={invalid}
                              />
                              {invalid && <FieldError errors={field.state.meta.errors} />}
                            </Field>
                          );
                        }}
                      </form.Field>
                    </div>
                    <form.Field name="uuid">
                      {(field) => {
                        const invalid = !field.state.meta.isValid;
                        return (
                          <Field data-invalid={invalid}>
                            <FieldLabel htmlFor="vless-uuid">{m.outbound_vless_uuid()}</FieldLabel>
                            <Input
                              id="vless-uuid"
                              type="password"
                              className="font-mono"
                              placeholder={isEdit ? m.outbound_secret_keep_placeholder() : ""}
                              value={field.state.value}
                              onChange={(e) => field.handleChange(e.target.value)}
                              aria-invalid={invalid}
                            />
                            {invalid && <FieldError errors={field.state.meta.errors} />}
                          </Field>
                        );
                      }}
                    </form.Field>
                    <div className="grid grid-cols-2 gap-3">
                      <form.Field name="vlessTransport">
                        {(field) => (
                          <Field>
                            <FieldLabel>{m.outbound_vless_transport()}</FieldLabel>
                            <Select
                              value={field.state.value}
                              onValueChange={(v) => field.handleChange(v as "raw" | "xhttp" | "ws")}
                            >
                              <SelectTrigger className="w-full">
                                <SelectValue>{field.state.value.toUpperCase()}</SelectValue>
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value="raw">RAW</SelectItem>
                                <SelectItem value="xhttp">XHTTP</SelectItem>
                                <SelectItem value="ws">WS</SelectItem>
                              </SelectContent>
                            </Select>
                          </Field>
                        )}
                      </form.Field>
                      <form.Field name="vlessSecurity">
                        {(field) => (
                          <Field>
                            <FieldLabel>{m.outbound_vless_security()}</FieldLabel>
                            <Select
                              value={field.state.value}
                              onValueChange={(v) => field.handleChange(v as "reality" | "tls")}
                            >
                              <SelectTrigger className="w-full">
                                <SelectValue>{field.state.value === "reality" ? "Reality" : "TLS"}</SelectValue>
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value="reality">Reality</SelectItem>
                                <SelectItem value="tls">TLS</SelectItem>
                              </SelectContent>
                            </Select>
                          </Field>
                        )}
                      </form.Field>
                    </div>
                    <form.Subscribe selector={(s) => s.values.vlessTransport}>
                      {(tr) =>
                        tr === "raw" ? (
                          <form.Field name="flow">
                            {(field) => (
                              <Field>
                                <FieldLabel htmlFor="vless-flow">{m.outbound_vless_flow()}</FieldLabel>
                                <Input
                                  id="vless-flow"
                                  className="font-mono"
                                  placeholder="xtls-rprx-vision"
                                  value={field.state.value}
                                  onChange={(e) => field.handleChange(e.target.value)}
                                />
                              </Field>
                            )}
                          </form.Field>
                        ) : (
                          <>
                            <div className="grid grid-cols-2 gap-3">
                              <form.Field name="vlessPath">
                                {(field) => (
                                  <Field>
                                    <FieldLabel htmlFor="vless-path">{m.outbound_vless_path()}</FieldLabel>
                                    <Input
                                      id="vless-path"
                                      className="font-mono"
                                      value={field.state.value}
                                      onChange={(e) => field.handleChange(e.target.value)}
                                    />
                                  </Field>
                                )}
                              </form.Field>
                              <form.Field name="vlessHost">
                                {(field) => (
                                  <Field>
                                    <FieldLabel htmlFor="vless-host">{m.outbound_vless_host()}</FieldLabel>
                                    <Input
                                      id="vless-host"
                                      className="font-mono"
                                      value={field.state.value}
                                      onChange={(e) => field.handleChange(e.target.value)}
                                    />
                                  </Field>
                                )}
                              </form.Field>
                            </div>
                            {tr === "xhttp" && (
                              <form.Field name="vlessMode">
                                {(field) => (
                                  <Field>
                                    <FieldLabel>{m.outbound_vless_mode()}</FieldLabel>
                                    <Select
                                      value={field.state.value}
                                      onValueChange={(val) => field.handleChange(val as "auto" | "packet-up")}
                                    >
                                      <SelectTrigger className="w-full">
                                        <SelectValue>{field.state.value}</SelectValue>
                                      </SelectTrigger>
                                      <SelectContent>
                                        <SelectItem value="auto">auto</SelectItem>
                                        <SelectItem value="packet-up">packet-up</SelectItem>
                                      </SelectContent>
                                    </Select>
                                  </Field>
                                )}
                              </form.Field>
                            )}
                          </>
                        )
                      }
                    </form.Subscribe>
                    <form.Field name="serverName">
                      {(field) => {
                        const invalid = !field.state.meta.isValid;
                        return (
                          <Field data-invalid={invalid}>
                            <FieldLabel htmlFor="vless-sni">{m.outbound_server_name()}</FieldLabel>
                            <Input
                              id="vless-sni"
                              className="font-mono"
                              value={field.state.value}
                              onChange={(e) => field.handleChange(e.target.value)}
                              aria-invalid={invalid}
                            />
                            {invalid && <FieldError errors={field.state.meta.errors} />}
                          </Field>
                        );
                      }}
                    </form.Field>
                    <form.Subscribe selector={(s) => s.values.vlessSecurity}>
                      {(sec) =>
                        sec === "reality" ? (
                          <div className="grid grid-cols-2 gap-3">
                            <form.Field name="vlessPublicKey">
                              {(field) => {
                                const invalid = !field.state.meta.isValid;
                                return (
                                  <Field data-invalid={invalid}>
                                    <FieldLabel htmlFor="vless-pbk">{m.outbound_vless_public_key()}</FieldLabel>
                                    <Input
                                      id="vless-pbk"
                                      className="font-mono"
                                      value={field.state.value}
                                      onChange={(e) => field.handleChange(e.target.value)}
                                      aria-invalid={invalid}
                                    />
                                    {invalid && <FieldError errors={field.state.meta.errors} />}
                                  </Field>
                                );
                              }}
                            </form.Field>
                            <form.Field name="vlessShortId">
                              {(field) => (
                                <Field>
                                  <FieldLabel htmlFor="vless-sid">{m.outbound_vless_short_id()}</FieldLabel>
                                  <Input
                                    id="vless-sid"
                                    className="font-mono"
                                    value={field.state.value}
                                    onChange={(e) => field.handleChange(e.target.value)}
                                  />
                                </Field>
                              )}
                            </form.Field>
                          </div>
                        ) : (
                          <form.Field name="pinnedPeerCertSha256">
                            {(field) => {
                              const invalid = !field.state.meta.isValid;
                              return (
                                <Field data-invalid={invalid}>
                                  <FieldLabel htmlFor="vless-pin">{m.outbound_cert_pin()}</FieldLabel>
                                  <Input
                                    id="vless-pin"
                                    className="font-mono text-xs"
                                    value={field.state.value}
                                    onChange={(e) => field.handleChange(e.target.value)}
                                    aria-invalid={invalid}
                                  />
                                  {invalid && <FieldError errors={field.state.meta.errors} />}
                                </Field>
                              );
                            }}
                          </form.Field>
                        )
                      }
                    </form.Subscribe>
                  </>
                );
              }

              // external_hysteria2
              return (
                <>
                  <div className="grid grid-cols-3 gap-3">
                    <div className="col-span-2">
                      <form.Field name="address">
                        {(field) => {
                          const invalid = !field.state.meta.isValid;
                          return (
                            <Field data-invalid={invalid}>
                              <FieldLabel htmlFor="hy2-addr">{m.outbound_address()}</FieldLabel>
                              <Input
                                id="hy2-addr"
                                className="font-mono"
                                value={field.state.value}
                                onChange={(e) => field.handleChange(e.target.value)}
                                aria-invalid={invalid}
                              />
                              {invalid && <FieldError errors={field.state.meta.errors} />}
                            </Field>
                          );
                        }}
                      </form.Field>
                    </div>
                    <form.Field name="port">
                      {(field) => {
                        const invalid = !field.state.meta.isValid;
                        return (
                          <Field data-invalid={invalid}>
                            <FieldLabel htmlFor="hy2-port">{m.outbound_port()}</FieldLabel>
                            <Input
                              id="hy2-port"
                              className="font-mono"
                              value={field.state.value}
                              onChange={(e) => field.handleChange(e.target.value)}
                              aria-invalid={invalid}
                            />
                            {invalid && <FieldError errors={field.state.meta.errors} />}
                          </Field>
                        );
                      }}
                    </form.Field>
                  </div>
                  <form.Field name="auth">
                    {(field) => {
                      const invalid = !field.state.meta.isValid;
                      return (
                        <Field data-invalid={invalid}>
                          <FieldLabel htmlFor="hy2-auth">{m.outbound_hy2_auth()}</FieldLabel>
                          <Input
                            id="hy2-auth"
                            type="password"
                            className="font-mono"
                            placeholder={isEdit ? m.outbound_secret_keep_placeholder() : ""}
                            value={field.state.value}
                            onChange={(e) => field.handleChange(e.target.value)}
                            aria-invalid={invalid}
                          />
                          {invalid && <FieldError errors={field.state.meta.errors} />}
                        </Field>
                      );
                    }}
                  </form.Field>
                  <form.Field name="serverName">
                    {(field) => {
                      const invalid = !field.state.meta.isValid;
                      return (
                        <Field data-invalid={invalid}>
                          <FieldLabel htmlFor="hy2-sni">{m.outbound_server_name()}</FieldLabel>
                          <Input
                            id="hy2-sni"
                            className="font-mono"
                            value={field.state.value}
                            onChange={(e) => field.handleChange(e.target.value)}
                            aria-invalid={invalid}
                          />
                          {invalid && <FieldError errors={field.state.meta.errors} />}
                        </Field>
                      );
                    }}
                  </form.Field>
                  <form.Field name="pinnedPeerCertSha256">
                    {(field) => {
                      const invalid = !field.state.meta.isValid;
                      return (
                        <Field data-invalid={invalid}>
                          <FieldLabel htmlFor="hy2-pin">{m.outbound_cert_pin()}</FieldLabel>
                          <Input
                            id="hy2-pin"
                            className="font-mono text-xs"
                            value={field.state.value}
                            onChange={(e) => field.handleChange(e.target.value)}
                            aria-invalid={invalid}
                          />
                          {invalid && <FieldError errors={field.state.meta.errors} />}
                        </Field>
                      );
                    }}
                  </form.Field>
                </>
              );
            }}
          </form.Subscribe>
        </FieldGroup>
      </ResponsiveDialogBody>

      <ResponsiveDialogFooter>
        <ResponsiveDialogCancel />
        <form.Subscribe selector={(s) => s.isSubmitting}>
          {(isSubmitting) => (
            <Button type="submit" disabled={isSubmitting}>
              {isSubmitting && <Spinner />}
              {m.save()}
            </Button>
          )}
        </form.Subscribe>
      </ResponsiveDialogFooter>
    </form>
  );
}
