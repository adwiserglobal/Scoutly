import { browserSupportsWebAuthn, startAuthentication, startRegistration } from '@simplewebauthn/browser';
import { auth } from '../lib/firebase';

export interface IdentityPassCredential {
  id: string;
  label: string;
  deviceType: string;
  backedUp: boolean;
}

async function identityPassRequest<T>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
  const currentUser = auth.currentUser;
  const token = currentUser ? await currentUser.getIdToken() : null;
  const endpoint = import.meta.env.DEV ? '/api/identity-pass' : '/api/leads';
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ action, ...payload }),
    cache: 'no-store',
  });

  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(result?.error || 'Não foi possível concluir a operação do Identity Pass.');
    (error as any).code = result?.code;
    throw error;
  }
  return result as T;
}

export function identityPassSupported(): boolean {
  return browserSupportsWebAuthn();
}

export async function authenticateWithIdentityPass(): Promise<string> {
  const options = await identityPassRequest<any>('authentication-options');
  const response = await startAuthentication({ optionsJSON: options });
  const result = await identityPassRequest<{ customToken: string }>('authenticate', { response });
  if (!result.customToken) throw new Error('O Identity Pass não retornou uma sessão válida.');
  return result.customToken;
}

export async function registerIdentityPass(label = 'Este dispositivo'): Promise<IdentityPassCredential[]> {
  if (!auth.currentUser) throw new Error('Entre na sua conta Scoutly antes de cadastrar o Identity Pass.');
  const options = await identityPassRequest<any>('registration-options');
  const response = await startRegistration({ optionsJSON: options });
  const result = await identityPassRequest<{ credentials: IdentityPassCredential[] }>('registration-verify', {
    response,
    label,
  });
  return result.credentials || [];
}

export async function listIdentityPasses(): Promise<IdentityPassCredential[]> {
  const result = await identityPassRequest<{ credentials: IdentityPassCredential[] }>('list');
  return result.credentials || [];
}

export async function removeIdentityPass(credentialId: string): Promise<IdentityPassCredential[]> {
  const result = await identityPassRequest<{ credentials: IdentityPassCredential[] }>('remove', { credentialId });
  return result.credentials || [];
}
