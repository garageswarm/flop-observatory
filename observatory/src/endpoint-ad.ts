import { accountKey } from "./account-key.js";
import { readRegularFile } from "./files.js";
import { strictJson } from "./transport.js";

type Row = { name: string; result: "pass" | "fail" | "UNKNOWN"; why: string };
type Fields = Record<string, unknown>;

function fields(value: unknown): Fields {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Fields : {};
}

function readFields(path: string | undefined): Fields {
  if (path === undefined) return {};
  const read = strictJson(readRegularFile(path));
  return "value" in read ? fields(read.value) : {};
}

function hex(value: unknown, bytes = 32): string | undefined {
  return typeof value === "string" && value.length === bytes * 2 && /^[0-9a-f]+$/.test(value) ? value : undefined;
}

function proofParses(record: Fields): boolean {
  const proof = fields(record.proof);
  const model = fields(proof.model_identity);
  const image = fields(proof.image);
  const backend = fields(proof.backend);
  const backendParses = proof.backend === undefined || [backend.version, backend.revision, backend.chat_profile]
    .every(value => typeof value === "string");
  return backendParses && [record.challenge, proof.genesis_hash, proof.account_id, proof.enclave_key,
    model.model_hash, model.decode_policy_hash, model.measured_root].every(value => hex(value) !== undefined)
    && hex(proof.signature, 64) !== undefined && typeof proof.ready === "boolean"
    && [model.requested_slug, model.registry_model, model.registry_version, model.backend_model_name,
      image.version, image.revision].every(value => typeof value === "string")
    && typeof model.precision === "number" && Number.isInteger(model.precision)
    && model.precision >= 0 && model.precision <= 255;
}

function canonicalOrigin(value: string): boolean {
  if (value.length > 256) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && value === url.origin
      && url.hostname.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
  } catch {
    return false;
  }
}

function unknown(name: string, why: string): Row {
  return { name, result: "UNKNOWN", why };
}

function compare(name: string, left: string | undefined, right: string | undefined): Row {
  if (!left || !right) return unknown(name, "missing or malformed comparison field");
  return left === right ? { name, result: "pass", why: "equal recorded bytes" }
    : { name, result: "fail", why: "different recorded bytes" };
}

export function endpointReport(offerPath: string, candidate: string, adPath?: string, genesisPath?: string, proofPath?: string) {
  const offer = fields(readFields(offerPath).offer);
  const ad = readFields(adPath);
  const genesis = readFields(genesisPath);
  const proof = readFields(proofPath);
  const origin: Row = typeof ad.endpoint !== "string" ? unknown("https_origin_match", "missing ad endpoint")
    : canonicalOrigin(candidate) && ad.endpoint === candidate
      ? { name: "https_origin_match", result: "pass", why: "string equality only" }
      : { name: "https_origin_match", result: "fail", why: "different strings or noncanonical HTTPS origin" };
  const issued = ad.issued_at_ms;
  const checks: Row[] = [
    unknown("ad_signature", "signature verification is unavailable"),
    compare("ad_account", hex(ad.account_id), typeof offer.miner === "string" ? accountKey(offer.miner) ?? undefined : undefined),
    compare("target_genesis", hex(ad.genesis_hash), hex(genesis.genesis_hash)),
    unknown("freshness", typeof issued === "number" && Number.isSafeInteger(issued) && issued >= 0
      ? `issued_at_ms ${issued}, acceptance window unknown` : "issuance time and acceptance window unknown"),
    origin, unknown("authenticated_origin", "authentication is unavailable"),
    compare("enclave_key_offer", hex(ad.enclave_key), typeof offer.enclaveKey === "string"
      ? hex(offer.enclaveKey.replace(/^0x/, "")) : undefined),
    unknown("model_hash_offer", "verified model identity unavailable"),
    unknown("enclave_key_registry", "registry binding unavailable"),
    unknown("model_hash_registry", "registry binding unavailable"),
    proofParses(proof) ? { name: "recorded_proof_parse", result: "pass", why: "parsed the published fields" }
      : unknown("recorded_proof_parse", "missing or malformed recorded proof"),
    unknown("proof_signature", "signature verification is unavailable"),
    unknown("endpoint_challenge", "a fresh challenge requires separate live contact"),
    unknown("offer_signature", "offer signature is not checked"),
    unknown("current_calibration", "this command does not read current calibration"),
    unknown("current_capacity", "this command does not read current capacity"),
  ];
  return { checks };
}
