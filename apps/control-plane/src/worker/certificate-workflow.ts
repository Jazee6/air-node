import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";

export type CertificateParams = { nodeId: string };

/** ACME DNS-01 证书签发（ADR-0002）。M0 只占位，在 M4 实现。 */
export class CertificateWorkflow extends WorkflowEntrypoint<Env, CertificateParams> {
  override async run(_event: WorkflowEvent<CertificateParams>, _step: WorkflowStep): Promise<void> {}
}
