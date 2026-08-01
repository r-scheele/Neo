import {
  constants,
  createCipheriv,
  createDecipheriv,
  createHmac,
  createPrivateKey,
  privateDecrypt,
  timingSafeEqual,
} from "node:crypto";

export type EncryptedWhatsAppFlowRequest = {
  encrypted_aes_key: string;
  encrypted_flow_data: string;
  initial_vector: string;
};

export type WhatsAppFlowEndpointRequest = {
  version?: string;
  action: "ping" | "INIT" | "data_exchange" | "BACK";
  screen?: string;
  data?: Record<string, unknown>;
  flow_token?: string;
};

export type WhatsAppFlowClientErrorNotification = {
  code: string;
  message?: string;
};

export type DecryptedWhatsAppFlowRequest = {
  request: WhatsAppFlowEndpointRequest;
  aesKey: Buffer;
  initialVector: Buffer;
};

export class WhatsAppFlowEndpointError extends Error {
  constructor(readonly status: 400 | 421 | 427 | 432 | 500, message: string) {
    super(message);
    this.name = "WhatsAppFlowEndpointError";
  }
}

export function verifyWhatsAppFlowEndpointSignature(rawBody: string, signature: string | undefined, appSecret: string): boolean {
  const supplied = signature?.startsWith("sha256=") ? signature.slice("sha256=".length) : undefined;
  if (!supplied || !/^[a-f0-9]{64}$/i.test(supplied)) return false;
  const expected = createHmac("sha256", required(appSecret, "Meta app secret")).update(rawBody).digest("hex");
  const suppliedBytes = Buffer.from(supplied.toLowerCase(), "utf8");
  const expectedBytes = Buffer.from(expected, "utf8");
  return suppliedBytes.length === expectedBytes.length && timingSafeEqual(suppliedBytes, expectedBytes);
}

export function decryptWhatsAppFlowRequest(
  envelope: EncryptedWhatsAppFlowRequest,
  privateKeyPem: string,
  passphrase?: string,
): DecryptedWhatsAppFlowRequest {
  const encryptedAesKey = decodeBase64(envelope.encrypted_aes_key, "encrypted AES key");
  const encryptedFlowData = decodeBase64(envelope.encrypted_flow_data, "encrypted Flow data");
  const initialVector = decodeBase64(envelope.initial_vector, "initial vector");
  if (initialVector.length !== 12 && initialVector.length !== 16) {
    throw new WhatsAppFlowEndpointError(400, "WhatsApp Flow initial vector must be 12 or 16 bytes.");
  }
  if (encryptedFlowData.length <= 16) throw new WhatsAppFlowEndpointError(400, "WhatsApp Flow data is too short.");

  let aesKey: Buffer;
  try {
    aesKey = privateDecrypt({
      key: createPrivateKey({ key: required(privateKeyPem, "WhatsApp Flow private key"), passphrase }),
      padding: constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: "sha256",
    }, encryptedAesKey);
  } catch {
    throw new WhatsAppFlowEndpointError(421, "WhatsApp Flow request key could not be decrypted.");
  }
  if (aesKey.length !== 16) throw new WhatsAppFlowEndpointError(421, "WhatsApp Flow AES key must be 16 bytes.");

  try {
    const tag = encryptedFlowData.subarray(encryptedFlowData.length - 16);
    const ciphertext = encryptedFlowData.subarray(0, encryptedFlowData.length - 16);
    const decipher = createDecipheriv("aes-128-gcm", aesKey, initialVector);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    return { request: validateEndpointRequest(JSON.parse(plaintext) as unknown), aesKey, initialVector };
  } catch (error) {
    if (error instanceof WhatsAppFlowEndpointError) throw error;
    throw new WhatsAppFlowEndpointError(400, "WhatsApp Flow request data is invalid.");
  }
}

export function encryptWhatsAppFlowResponse(response: Record<string, unknown>, aesKey: Buffer, initialVector: Buffer): string {
  if (aesKey.length !== 16 || (initialVector.length !== 12 && initialVector.length !== 16)) {
    throw new WhatsAppFlowEndpointError(500, "WhatsApp Flow response encryption inputs are invalid.");
  }
  const responseVector = Buffer.from(initialVector.map((byte) => byte ^ 0xff));
  const cipher = createCipheriv("aes-128-gcm", aesKey, responseVector);
  return Buffer.concat([
    cipher.update(JSON.stringify(response), "utf8"),
    cipher.final(),
    cipher.getAuthTag(),
  ]).toString("base64");
}

export function parseEncryptedWhatsAppFlowRequest(rawBody: string): EncryptedWhatsAppFlowRequest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody) as unknown;
  } catch {
    throw new WhatsAppFlowEndpointError(400, "WhatsApp Flow request body must be JSON.");
  }
  if (!isRecord(parsed)) throw new WhatsAppFlowEndpointError(400, "WhatsApp Flow request body must be an object.");
  const allowed = new Set(["encrypted_aes_key", "encrypted_flow_data", "initial_vector"]);
  if (Object.keys(parsed).some((key) => !allowed.has(key))) throw new WhatsAppFlowEndpointError(400, "WhatsApp Flow request contains an unknown field.");
  return {
    encrypted_aes_key: requiredString(parsed.encrypted_aes_key, "encrypted_aes_key"),
    encrypted_flow_data: requiredString(parsed.encrypted_flow_data, "encrypted_flow_data"),
    initial_vector: requiredString(parsed.initial_vector, "initial_vector"),
  };
}

export function whatsappFlowClientErrorNotification(
  request: WhatsAppFlowEndpointRequest,
): WhatsAppFlowClientErrorNotification | undefined {
  const data = request.data;
  if (!data || (!Object.hasOwn(data, "error") && !Object.hasOwn(data, "error_message"))) return undefined;
  const rawError = data.error;
  const errorRecord = isRecord(rawError) ? rawError : undefined;
  const code = boundedDiagnosticText(rawError, 120)
    ?? boundedDiagnosticText(errorRecord?.code, 120)
    ?? boundedDiagnosticText(errorRecord?.error_code, 120)
    ?? boundedDiagnosticText(errorRecord?.type, 120)
    ?? "client_error";
  const message = boundedDiagnosticText(data.error_message, 500)
    ?? boundedDiagnosticText(errorRecord?.message, 500);
  return { code, ...(message ? { message } : {}) };
}

function validateEndpointRequest(value: unknown): WhatsAppFlowEndpointRequest {
  if (!isRecord(value)) throw new WhatsAppFlowEndpointError(400, "Decrypted WhatsApp Flow request must be an object.");
  const allowed = new Set(["version", "action", "screen", "data", "flow_token"]);
  if (Object.keys(value).some((key) => !allowed.has(key))) throw new WhatsAppFlowEndpointError(400, "Decrypted WhatsApp Flow request contains an unknown field.");
  const action = requiredString(value.action, "action");
  if (!["ping", "INIT", "data_exchange", "BACK"].includes(action)) throw new WhatsAppFlowEndpointError(400, "WhatsApp Flow action is unsupported.");
  if (value.data !== undefined && !isRecord(value.data)) throw new WhatsAppFlowEndpointError(400, "WhatsApp Flow data must be an object.");
  const data = value.data as Record<string, unknown> | undefined;
  const clientError = Boolean(data && (Object.hasOwn(data, "error") || Object.hasOwn(data, "error_message")));
  const versionMissing = value.version === undefined || (typeof value.version === "string" && !value.version.trim());
  const version = versionMissing && clientError
    ? undefined
    : versionMissing && (action === "INIT" || action === "ping")
      ? "3.0"
      : requiredString(
        value.version,
        `version for ${action} request${data ? ` with data fields [${Object.keys(data).sort().join(", ")}]` : ""}`,
      );
  const screen = typeof value.screen === "string" && !value.screen.trim()
    ? undefined
    : value.screen === undefined
      ? undefined
      : requiredString(value.screen, "screen");
  if ((action === "data_exchange" || action === "BACK") && !screen && !clientError) {
    throw new WhatsAppFlowEndpointError(400, "WhatsApp Flow screen is required.");
  }
  return {
    ...(version ? { version } : {}),
    action: action as WhatsAppFlowEndpointRequest["action"],
    ...(screen ? { screen } : {}),
    ...(data === undefined ? {} : { data }),
    ...(value.flow_token === undefined ? {} : { flow_token: requiredString(value.flow_token, "flow_token") }),
  };
}

function decodeBase64(value: string, label: string): Buffer {
  const normalized = required(value, label);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalized) || normalized.length % 4 !== 0) {
    throw new WhatsAppFlowEndpointError(400, `WhatsApp Flow ${label} is not valid base64.`);
  }
  return Buffer.from(normalized, "base64");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new WhatsAppFlowEndpointError(400, `WhatsApp Flow ${label} is required.`);
  return value.trim();
}

function boundedDiagnosticText(value: unknown, maximumLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return normalized ? normalized.slice(0, maximumLength) : undefined;
}

function required(value: string | undefined, label: string): string {
  const normalized = value?.trim();
  if (!normalized) throw new WhatsAppFlowEndpointError(400, `${label} is required.`);
  return normalized;
}
