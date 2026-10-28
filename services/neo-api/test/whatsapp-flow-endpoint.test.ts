import assert from "node:assert/strict";
import {
  constants,
  createCipheriv,
  createDecipheriv,
  createHmac,
  generateKeyPairSync,
  publicEncrypt,
  randomBytes,
} from "node:crypto";
import test from "node:test";

import {
  decryptWhatsAppFlowRequest,
  encryptWhatsAppFlowResponse,
  parseEncryptedWhatsAppFlowRequest,
  verifyWhatsAppFlowEndpointSignature,
  whatsappFlowClientErrorNotification,
  WhatsAppFlowEndpointError,
} from "../src/shared/whatsapp-flow-endpoint";

test("WhatsApp Flow endpoint verifies, decrypts, and encrypts Meta data-exchange payloads", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const aesKey = randomBytes(16);
  const initialVector = randomBytes(16);
  const request = { version: "3.0", action: "INIT", screen: "", flow_token: "wft1.test.token", data: {} };
  const cipher = createCipheriv("aes-128-gcm", aesKey, initialVector);
  const encryptedFlowData = Buffer.concat([cipher.update(JSON.stringify(request), "utf8"), cipher.final(), cipher.getAuthTag()]);
  const envelope = {
    encrypted_aes_key: publicEncrypt({ key: publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, aesKey).toString("base64"),
    encrypted_flow_data: encryptedFlowData.toString("base64"),
    initial_vector: initialVector.toString("base64"),
  };
  const rawBody = JSON.stringify(envelope);
  const signature = `sha256=${createHmac("sha256", "meta-secret").update(rawBody).digest("hex")}`;

  assert.equal(verifyWhatsAppFlowEndpointSignature(rawBody, signature, "meta-secret"), true);
  assert.equal(verifyWhatsAppFlowEndpointSignature(rawBody, "sha256=bad", "meta-secret"), false);
  const decrypted = decryptWhatsAppFlowRequest(parseEncryptedWhatsAppFlowRequest(rawBody), privateKey.export({ type: "pkcs8", format: "pem" }).toString());
  assert.deepEqual(decrypted.request, { version: "3.0", action: "INIT", flow_token: "wft1.test.token", data: {} });

  const response = { screen: "SHOP", data: { title: "Choose a shop" } };
  const encryptedResponse = Buffer.from(encryptWhatsAppFlowResponse(response, decrypted.aesKey, decrypted.initialVector), "base64");
  const responseVector = Buffer.from(initialVector.map((byte) => byte ^ 0xff));
  const decipher = createDecipheriv("aes-128-gcm", aesKey, responseVector);
  decipher.setAuthTag(encryptedResponse.subarray(encryptedResponse.length - 16));
  const plaintext = Buffer.concat([decipher.update(encryptedResponse.subarray(0, -16)), decipher.final()]).toString("utf8");
  assert.deepEqual(JSON.parse(plaintext), response);
});

test("WhatsApp Flow endpoint rejects malformed envelopes and wrong private keys without leaking details", () => {
  const first = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const second = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const aesKey = randomBytes(16);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-128-gcm", aesKey, iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify({ version: "3.0", action: "ping" })), cipher.final(), cipher.getAuthTag()]);
  const envelope = {
    encrypted_aes_key: publicEncrypt({ key: first.publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, aesKey).toString("base64"),
    encrypted_flow_data: encrypted.toString("base64"),
    initial_vector: iv.toString("base64"),
  };

  assert.throws(() => parseEncryptedWhatsAppFlowRequest("{}"), WhatsAppFlowEndpointError);
  assert.throws(
    () => decryptWhatsAppFlowRequest(envelope, second.privateKey.export({ type: "pkcs8", format: "pem" }).toString()),
    (error) => error instanceof WhatsAppFlowEndpointError && error.status === 421 && !error.message.includes("PRIVATE KEY"),
  );
});

test("WhatsApp Flow endpoint accepts Meta client-error notifications before strict request routing", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const aesKey = randomBytes(16);
  const iv = randomBytes(12);
  const request = {
    version: null,
    action: "INIT",
    data: {
      error: {
        code: " payload-schema-error ",
      },
      error_message: " ADDRESS response did not match the screen schema.\nRetry blocked. ",
    },
  };
  const cipher = createCipheriv("aes-128-gcm", aesKey, iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(request)), cipher.final(), cipher.getAuthTag()]);
  const envelope = {
    encrypted_aes_key: publicEncrypt({ key: publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, aesKey).toString("base64"),
    encrypted_flow_data: encrypted.toString("base64"),
    initial_vector: iv.toString("base64"),
  };

  const decrypted = decryptWhatsAppFlowRequest(envelope, privateKey.export({ type: "pkcs8", format: "pem" }).toString());
  assert.deepEqual(decrypted.request, { action: request.action, data: request.data });
  assert.deepEqual(whatsappFlowClientErrorNotification(decrypted.request), {
    code: "payload-schema-error",
    message: "ADDRESS response did not match the screen schema. Retry blocked.",
  });
  assert.deepEqual(whatsappFlowClientErrorNotification({
    action: "INIT",
    data: { error: true, error_message: "The device rejected the endpoint response." },
  }), {
    code: "client_error",
    message: "The device rejected the endpoint response.",
  });
  assert.deepEqual(whatsappFlowClientErrorNotification({
    action: "INIT",
    data: { error: "", error_message: "The device rejected a versionless response." },
  }), {
    code: "client_error",
    message: "The device rejected a versionless response.",
  });

  const versionlessInitCipher = createCipheriv("aes-128-gcm", aesKey, iv);
  const versionlessInit = Buffer.concat([
    versionlessInitCipher.update(JSON.stringify({ action: "INIT", data: {} })),
    versionlessInitCipher.final(),
    versionlessInitCipher.getAuthTag(),
  ]);
  assert.deepEqual(
    decryptWhatsAppFlowRequest(
      { ...envelope, encrypted_flow_data: versionlessInit.toString("base64") },
      privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    ).request,
    { version: "3.0", action: "INIT", data: {} },
  );

  const invalidExchangeCipher = createCipheriv("aes-128-gcm", aesKey, iv);
  const invalidExchange = Buffer.concat([
    invalidExchangeCipher.update(JSON.stringify({ action: "data_exchange", screen: "ADDRESS", data: {} })),
    invalidExchangeCipher.final(),
    invalidExchangeCipher.getAuthTag(),
  ]);
  assert.throws(
    () => decryptWhatsAppFlowRequest(
      { ...envelope, encrypted_flow_data: invalidExchange.toString("base64") },
      privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    ),
    (error) => error instanceof WhatsAppFlowEndpointError
      && /version for data_exchange request with data fields \[\] is required/i.test(error.message),
  );
});
