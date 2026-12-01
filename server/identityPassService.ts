import { createHash, createHmac, createSign } from 'node:crypto';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { appDataRequest, dbValue, ensureAppUser } from './appDataService.js';
import { requireFirebaseIdentity } from './firebaseTokenService.js';

type RequestLike = {
  method?: string;
  headers: Record<string, any>;
  body?: any;
  socket?: { remoteAddress?: string };
};

type ResponseLike = {
  status(code: number): ResponseLike;
  json(payload: unknown): unknown;
  setHeader?(name: string, value: string): void;
};

type PasskeyRow = {
  credential_id: string;
  firebase_uid: string;
  public_key: string;
  counter: number | string;
  transports: string[] | null;
  device_type: string | null;
  backed_up: boolean;
  label: string;
  last_ip_hash?: string | null;
  last_user_agent_hash?: string | null;
};

const RP_NAME = 'Scoutly';
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT = 20;

function rpId() {
  return String(process.env.IDENTITY_PASS_RP_ID || (process.env.NODE_ENV === 'production' ? 'scoutly.pro' : 'localhost')).trim();
}

function expectedOrigins(): string[] {
  const configured = String(process.env.IDENTITY_PASS_ORIGINS || '').split(',').map((value) => value.trim()).filter(Boolean);
  if (configured.length) return configured;

  return process.env.NODE_ENV === 'production'
    ? ['https://scoutly.pro', 'https://www.scoutly.pro']
    : ['http://localhost:3000', 'http://localhost:5173'];
}

function headerValue(req: RequestLike, name: string): string {
  const value = req.headers?.[name.toLowerCase()];
  if (Array.isArray(value)) return String(value[0] || '');
  return String(value || '');
}

function requestIp(req: RequestLike): string {
  const realIp = headerValue(req, 'x-real-ip');
  if (realIp) return realIp.trim().slice(0, 80);
  const forwarded = headerValue(req, 'x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0].trim().slice(0, 80);
  return String(req.socket?.remoteAddress || 'unknown').slice(0, 80);
}

function contextHash(value: string): string {
  const key = String(process.env.SCOUTLY_APP_SUPABASE_SECRET_KEY || process.env.SCOUTLY_APP_SUPABASE_SERVICE_ROLE_KEY || '');
  if (!key) throw Object.assign(new Error('O Identity Pass não está configurado.'), { statusCode: 503 });
  return createHmac('sha256', key).update(value || 'unknown').digest('hex');
}

function requestContext(req: RequestLike) {
  return {
    ipHash: contextHash(requestIp(req)),
    userAgentHash: contextHash(headerValue(req, 'user-agent').slice(0, 500)),
  };
}

function getFirebaseServiceAccount() {
  const raw = String(process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim();
  if (!raw) {
    throw Object.assign(new Error('Identity Pass ainda não foi ativado neste ambiente. Falta configurar a credencial administrativa do Firebase.'), {
      statusCode: 503,
      code: 'IDENTITY_PASS_FIREBASE_ADMIN_MISSING',
    });
  }

  let serviceAccount: any;
  try {
    const json = raw.startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8');
    serviceAccount = JSON.parse(json);
  } catch {
    throw Object.assign(new Error('A configuração administrativa do Firebase está inválida.'), { statusCode: 503 });
  }

  const expectedProject = String(process.env.FIREBASE_PROJECT_ID || 'gen-lang-client-0931227900');
  if (
    serviceAccount.project_id !== expectedProject ||
    typeof serviceAccount.client_email !== 'string' ||
    typeof serviceAccount.private_key !== 'string'
  ) {
    throw Object.assign(new Error('A credencial administrativa não corresponde ao projeto Firebase do Scoutly.'), { statusCode: 503 });
  }
  return { ...serviceAccount, project_id: expectedProject };
}

async function createFirebaseSession(uid: string): Promise<string> {
  if (!uid || uid.length > 128) {
    throw Object.assign(new Error('Conta Firebase inválida para o Identity Pass.'), { statusCode: 400 });
  }

  const account = getFirebaseServiceAccount();
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const header = encode({ alg: 'RS256', typ: 'JWT' });
  const payload = encode({
    iss: account.client_email,
    sub: account.client_email,
    aud: 'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit',
    iat: now,
    exp: now + 55 * 60,
    uid,
    claims: { identity_pass: true },
  });
  const unsigned = header + '.' + payload;
  const signer = createSign('RSA-SHA256');
  signer.update(unsigned);
  signer.end();
  const signature = signer.sign(account.private_key).toString('base64url');
  return unsigned + '.' + signature;
}

function decodeChallenge(response: any, expectedType: 'webauthn.create' | 'webauthn.get'): string {
  const encoded = response?.response?.clientDataJSON;
  if (typeof encoded !== 'string' || encoded.length > 10000) {
    throw Object.assign(new Error('Resposta de autenticação inválida.'), { statusCode: 400 });
  }

  let clientData: any;
  try {
    clientData = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    throw Object.assign(new Error('Não foi possível validar a resposta do dispositivo.'), { statusCode: 400 });
  }

  if (clientData?.type !== expectedType || typeof clientData?.challenge !== 'string') {
    throw Object.assign(new Error('Desafio de autenticação inválido.'), { statusCode: 400 });
  }
  return clientData.challenge;
}

async function saveChallenge(challenge: string, purpose: 'registration' | 'authentication', uid: string | null, req: RequestLike) {
  const context = requestContext(req);
  const expiresAt = new Date(Date.now() + CHALLENGE_TTL_MS).toISOString();

  await appDataRequest('identity_pass_challenges?expires_at=lt.' + dbValue(new Date().toISOString()), {
    method: 'DELETE',
    headers: { Prefer: 'return=minimal' },
  }).catch(() => undefined);

  await appDataRequest('identity_pass_challenges', {
    method: 'POST',
    headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({
      challenge,
      purpose,
      firebase_uid: uid,
      source_ip_hash: context.ipHash,
      source_user_agent_hash: context.userAgentHash,
      expires_at: expiresAt,
    }),
  });
}

async function consumeChallenge(challenge: string, purpose: 'registration' | 'authentication', uid?: string) {
  const filters = [
    'challenge=eq.' + dbValue(challenge),
    'purpose=eq.' + purpose,
    'expires_at=gt.' + dbValue(new Date().toISOString()),
    'select=challenge,firebase_uid',
  ];
  if (uid) filters.push('firebase_uid=eq.' + dbValue(uid));

  const rows = await appDataRequest<Array<{ challenge: string; firebase_uid: string | null }>>(
    'identity_pass_challenges?' + filters.join('&'),
    {
      method: 'DELETE',
      headers: { Prefer: 'return=representation' },
    }
  );
  if (!rows.length) {
    throw Object.assign(new Error('Esta tentativa expirou ou já foi utilizada. Tente novamente.'), { statusCode: 400 });
  }
  return rows[0];
}

async function getUserPasskeys(uid: string): Promise<PasskeyRow[]> {
  return appDataRequest<PasskeyRow[]>(
    'identity_pass_credentials?firebase_uid=eq.' + dbValue(uid) +
    '&select=credential_id,firebase_uid,public_key,counter,transports,device_type,backed_up,label,last_ip_hash,last_user_agent_hash&order=created_at.asc'
  );
}

async function enforceLoginRateLimit(req: RequestLike) {
  const { ipHash } = requestContext(req);
  const since = new Date(Date.now() - RATE_WINDOW_MS).toISOString();
  const rows = await appDataRequest<Array<{ id: number }>>(
    'identity_pass_attempts?source_ip_hash=eq.' + dbValue(ipHash) +
    '&created_at=gte.' + dbValue(since) + '&select=id&limit=' + (RATE_LIMIT + 1)
  );
  if (rows.length >= RATE_LIMIT) {
    throw Object.assign(new Error('Muitas tentativas de Identity Pass. Aguarde alguns minutos e tente novamente.'), { statusCode: 429 });
  }

  await appDataRequest('identity_pass_attempts', {
    method: 'POST',
    headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({ source_ip_hash: ipHash }),
  });
}

function safeCredential(row: PasskeyRow) {
  return {
    id: row.credential_id,
    label: row.label || 'Dispositivo',
    deviceType: row.device_type || 'unknown',
    backedUp: Boolean(row.backed_up),
  };
}

async function handleAction(req: RequestLike, action: string) {
  if (action === 'authentication-options') {
    await enforceLoginRateLimit(req);
    const available = await appDataRequest<Array<{ credential_id: string }>>(
      'identity_pass_credentials?select=credential_id&limit=1'
    );
    if (!available.length) {
      throw Object.assign(new Error('Ainda não há passkeys cadastradas no Scoutly. Entre com sua conta e ative o Identity Pass nas configurações.'), { statusCode: 404 });
    }

    const options = await generateAuthenticationOptions({
      rpID: rpId(),
      allowCredentials: [],
      userVerification: 'required',
    });
    await saveChallenge(options.challenge, 'authentication', null, req);
    return options;
  }

  if (action === 'authenticate') {
    await enforceLoginRateLimit(req);
    const response = req.body?.response;
    if (!response?.id || typeof response.id !== 'string' || response.id.length > 2048) {
      throw Object.assign(new Error('Credencial de Identity Pass inválida.'), { statusCode: 400 });
    }

    const challenge = decodeChallenge(response, 'webauthn.get');
    await consumeChallenge(challenge, 'authentication');

    const matches = await appDataRequest<PasskeyRow[]>(
      'identity_pass_credentials?credential_id=eq.' + dbValue(response.id) +
      '&select=credential_id,firebase_uid,public_key,counter,transports,device_type,backed_up,label,last_ip_hash,last_user_agent_hash&limit=1'
    );
    const passkey = matches[0];
    if (!passkey) {
      throw Object.assign(new Error('Não foi possível reconhecer este Identity Pass.'), { statusCode: 401 });
    }

    const verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: expectedOrigins(),
      expectedRPID: rpId(),
      requireUserVerification: true,
      credential: {
        id: passkey.credential_id,
        publicKey: new Uint8Array(Buffer.from(passkey.public_key, 'base64url')),
        counter: Number(passkey.counter || 0),
        transports: (passkey.transports || []) as any,
      },
    });

    if (!verification.verified) {
      throw Object.assign(new Error('A verificação do Identity Pass não foi concluída.'), { statusCode: 401 });
    }

    const context = requestContext(req);
    await appDataRequest(
      'identity_pass_credentials?credential_id=eq.' + dbValue(passkey.credential_id),
      {
        method: 'PATCH',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({
          counter: verification.authenticationInfo.newCounter,
          last_used_at: new Date().toISOString(),
          last_ip_hash: context.ipHash,
          last_user_agent_hash: context.userAgentHash,
        }),
      }
    );

    const customToken = await createFirebaseSession(passkey.firebase_uid);
    return { verified: true, customToken };
  }

  const identity = await requireFirebaseIdentity(req);
  await ensureAppUser(identity);

  if (action === 'list') {
    const passkeys = await getUserPasskeys(identity.uid);
    return { credentials: passkeys.map(safeCredential) };
  }

  if (action === 'registration-options') {
    const passkeys = await getUserPasskeys(identity.uid);
    if (passkeys.length > 0) {
      throw Object.assign(new Error('Esta conta já tem um Identity Pass ativo. Remova a credencial atual antes de cadastrar outra.'), {
        statusCode: 409,
        code: 'IDENTITY_PASS_ALREADY_ACTIVE',
      });
    }
    const options = await generateRegistrationOptions({
      rpName: RP_NAME,
      rpID: rpId(),
      userID: new Uint8Array(createHash('sha256').update(identity.uid).digest()),
      userName: identity.email || identity.uid,
      userDisplayName: identity.displayName || identity.email || 'Scoutly user',
      attestationType: 'none',
      supportedAlgorithmIDs: [-7, -257],
      excludeCredentials: passkeys.map((passkey) => ({
        id: passkey.credential_id,
        transports: (passkey.transports || []) as any,
      })),
      authenticatorSelection: {
        residentKey: 'required',
        userVerification: 'required',
      },
    });
    await saveChallenge(options.challenge, 'registration', identity.uid, req);
    return options;
  }

  if (action === 'registration-verify') {
    const response = req.body?.response;
    if (!response?.id || typeof response.id !== 'string') {
      throw Object.assign(new Error('Resposta de cadastro do Identity Pass inválida.'), { statusCode: 400 });
    }
    const challenge = decodeChallenge(response, 'webauthn.create');
    await consumeChallenge(challenge, 'registration', identity.uid);

    const verification = await verifyRegistrationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: expectedOrigins(),
      expectedRPID: rpId(),
      requireUserVerification: true,
    });
    if (!verification.verified || !verification.registrationInfo) {
      throw Object.assign(new Error('Não foi possível confirmar o cadastro desta passkey.'), { statusCode: 400 });
    }

    const credential = verification.registrationInfo.credential;
    const context = requestContext(req);
    const label = String(req.body?.label || 'Este dispositivo').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 80) || 'Este dispositivo';
    await appDataRequest('identity_pass_credentials', {
      method: 'POST',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({
        credential_id: credential.id,
        firebase_uid: identity.uid,
        public_key: Buffer.from(credential.publicKey).toString('base64url'),
        counter: credential.counter,
        transports: credential.transports || [],
        device_type: verification.registrationInfo.credentialDeviceType,
        backed_up: verification.registrationInfo.credentialBackedUp,
        label,
        last_ip_hash: context.ipHash,
        last_user_agent_hash: context.userAgentHash,
      }),
    });

    return { verified: true, credentials: (await getUserPasskeys(identity.uid)).map(safeCredential) };
  }

  if (action === 'remove') {
    const credentialId = String(req.body?.credentialId || '');
    if (!credentialId || credentialId.length > 2048) {
      throw Object.assign(new Error('Selecione uma credencial válida.'), { statusCode: 400 });
    }
    const removed = await appDataRequest<Array<{ credential_id: string }>>(
      'identity_pass_credentials?credential_id=eq.' + dbValue(credentialId) +
      '&firebase_uid=eq.' + dbValue(identity.uid) + '&select=credential_id',
      {
        method: 'DELETE',
        headers: { Prefer: 'return=representation' },
      }
    );
    if (!removed.length) {
      throw Object.assign(new Error('Este dispositivo não está vinculado à sua conta.'), { statusCode: 404 });
    }
    return { success: true, credentials: (await getUserPasskeys(identity.uid)).map(safeCredential) };
  }

  throw Object.assign(new Error('Ação do Identity Pass não reconhecida.'), { statusCode: 400 });
}

export async function identityPassHandler(req: RequestLike, res: ResponseLike) {
  if (req.method !== 'POST') {
    res.setHeader?.('Allow', 'POST');
    return res.status(405).json({ error: 'Método não permitido.' });
  }

  res.setHeader?.('Cache-Control', 'no-store');
  try {
    const action = String(req.body?.action || '');
    const result = await handleAction(req, action);
    return res.status(200).json(result);
  } catch (error: any) {
    const statusCode = Number(error?.statusCode) || 400;
    if (statusCode >= 500) {
      console.error('[Scoutly Identity Pass]', error?.message || error);
    }
    const message = statusCode >= 500
      ? (error?.code === 'IDENTITY_PASS_FIREBASE_ADMIN_MISSING'
          ? error.message
          : 'Não foi possível concluir esta operação do Identity Pass agora. Verifique a configuração e tente novamente.')
      : String(error?.message || 'Não foi possível validar esta credencial.');
    return res.status(statusCode).json({ error: message, code: error?.code });
  }
}
