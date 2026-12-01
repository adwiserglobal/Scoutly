import { useCallback, useEffect, useState } from 'react';
import { Fingerprint, Loader2, ShieldCheck, Smartphone, Trash2 } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import {
  identityPassSupported,
  listIdentityPasses,
  registerIdentityPass,
  removeIdentityPass,
  type IdentityPassCredential,
} from '../../services/identityPass';

function formatDate(value?: string) {
  if (!value) return '';
  return new Date(value).toLocaleDateString('pt-BR');
}

export default function IdentityPassSection() {
  const { user } = useAuth();
  const [credentials, setCredentials] = useState<IdentityPassCredential[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  const supported = identityPassSupported();

  const refresh = useCallback(async () => {
    if (!user) return;
    try {
      const items = await listIdentityPasses();
      setCredentials(items);
      setError('');
    } catch (err: any) {
      setError(err?.message || 'Não foi possível carregar suas passkeys.');
    } finally {
      setLoading(false);
    }
  }, [user?.uid]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const addPasskey = async () => {
    if (busy || !supported || credentials.length > 0) return;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const updated = await registerIdentityPass('Este dispositivo');
      setCredentials(updated);
      setMessage('Identity Pass ativado neste dispositivo. Você já pode usar essa forma de login.');
    } catch (err: any) {
      if (err?.name === 'NotAllowedError') {
        setError('O cadastro foi cancelado ou não foi concluído no dispositivo.');
      } else {
        setError(err?.message || 'Não foi possível ativar o Identity Pass.');
      }
    } finally {
      setBusy(false);
    }
  };

  const removePasskey = async (credentialId: string) => {
    if (busy) return;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const updated = await removeIdentityPass(credentialId);
      setCredentials(updated);
      setMessage('Dispositivo removido da sua conta.');
    } catch (err: any) {
      setError(err?.message || 'Não foi possível remover este dispositivo.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="rounded-[22px] border border-white/[0.08] bg-[#111418] p-5 shadow-[0_14px_40px_rgba(0,0,0,0.16)] md:p-6">
      <div className="mb-5 flex items-start gap-3">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[#FF5A12]/20 bg-[#FF5A12]/[0.08] text-[#FF8750]">
          <Fingerprint className="h-5 w-5" />
        </div>
        <div>
          <h2 className="text-sm font-semibold text-white">Identity Pass</h2>
          <p className="mt-1 max-w-xl text-xs leading-relaxed text-stone-500">
            Entre no Scoutly usando a chave de acesso protegida pelo seu dispositivo, sem digitar senha.
            O Identity Pass fica vinculado a esta conta.
          </p>
        </div>
      </div>

      {error && (
        <div role="alert" className="mb-4 rounded-xl border border-rose-400/20 bg-rose-500/[0.07] px-3.5 py-3 text-xs leading-relaxed text-rose-300">
          {error}
        </div>
      )}
      {message && (
        <div role="status" className="mb-4 rounded-xl border border-emerald-400/20 bg-emerald-500/[0.07] px-3.5 py-3 text-xs leading-relaxed text-emerald-300">
          {message}
        </div>
      )}

      {!supported ? (
        <div className="rounded-xl border border-white/[0.07] bg-[#0b0e12] px-4 py-3 text-xs leading-relaxed text-stone-400">
          Este navegador não oferece suporte a passkeys. Atualize o navegador ou tente em outro dispositivo compatível.
        </div>
      ) : (
        <>
          <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-center gap-2 text-xs text-stone-400">
              <ShieldCheck className="h-4 w-4 text-emerald-400" />
              <span>{credentials.length ? `${credentials.length} dispositivo(s) vinculado(s)` : 'Nenhum dispositivo vinculado ainda'}</span>
            </div>
            <button
              type="button"
              onClick={addPasskey}
              disabled={busy || loading || credentials.length > 0}
              className={`inline-flex items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-xs font-semibold transition disabled:cursor-not-allowed disabled:opacity-55 ${credentials.length > 0 ? 'border border-emerald-400/20 bg-emerald-500/[0.08] text-emerald-300' : 'bg-[#FF5A12] text-white hover:bg-[#ff6a27]'}`}
            >
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Fingerprint className="h-4 w-4" />}
              {credentials.length > 0 ? 'Identity Pass ativado' : 'Ativar neste dispositivo'}
            </button>
          </div>

          {loading ? (
            <div className="flex items-center gap-2 py-3 text-xs text-stone-500">
              <Loader2 className="h-4 w-4 animate-spin" /> Carregando dispositivos...
            </div>
          ) : credentials.length > 0 ? (
            <div className="space-y-2">
              {credentials.map((credential) => (
                <div key={credential.id} className="flex flex-col gap-3 rounded-xl border border-white/[0.07] bg-[#0b0e12] px-3.5 py-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex min-w-0 items-center gap-3">
                    <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-white/[0.05] text-stone-400">
                      <Smartphone className="h-4 w-4" />
                    </div>
                    <div className="min-w-0">
                      <p className="truncate text-xs font-semibold text-white">{credential.label || 'Dispositivo'}</p>
                      <p className="mt-1 text-[10px] text-stone-500">
                        {credential.backedUp ? 'Sincronizada pelo gerenciador de senhas' : 'Credencial deste dispositivo'}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => removePasskey(credential.id)}
                    disabled={busy}
                    className="inline-flex items-center justify-center gap-1.5 self-start rounded-lg border border-white/[0.08] px-3 py-2 text-[10px] font-semibold text-stone-400 transition hover:border-rose-400/25 hover:bg-rose-500/[0.07] hover:text-rose-300 disabled:opacity-50 sm:self-auto"
                    aria-label={`Remover ${credential.label || 'dispositivo'}`}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    Remover
                  </button>
                </div>
              ))}
            </div>
          ) : (
            <p className="rounded-xl border border-white/[0.07] bg-[#0b0e12] px-4 py-3 text-xs leading-relaxed text-stone-500">
              Ative o Identity Pass neste dispositivo. Depois disso, ele aparecerá como uma opção na tela de login.
            </p>
          )}
        </>
      )}
    </section>
  );
}
