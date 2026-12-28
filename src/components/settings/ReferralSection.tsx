import { useCallback, useEffect, useState } from 'react';
import { auth } from '../../lib/firebase';

type ReferralData = {
  code: string; link: string;
  referrals: Array<{ id: string; status: string; created_at: string; first_paid_at?: string | null }>;
  commissions: Array<{ id: string; billing_cycle: number; currency: string; commission_amount: number; status: string; created_at: string }>;
  totals: Record<string, number>;
};

function money(cents: number, currency = 'brl') {
  return (Number(cents || 0) / 100).toLocaleString('pt-BR', { style: 'currency', currency: currency.toUpperCase() });
}

export default function ReferralSection() {
  const [data, setData] = useState<ReferralData | null>(null);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [loading, setLoading] = useState(true);
  const load = useCallback(async () => {
    try {
      const token = await auth.currentUser?.getIdToken();
      if (!token) throw new Error('Faça login novamente para carregar suas indicações.');
      const response = await fetch('/api/referrals', { headers: { Authorization: `Bearer ${token}` } });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || 'Não foi possível carregar suas indicações.');
      setData(body); setError('');
    } catch (e: any) { setError(e?.message || 'Erro ao carregar indicações.'); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const copy = async () => {
    if (!data?.link) return;
    try { await navigator.clipboard.writeText(data.link); setCopied(true); window.setTimeout(() => setCopied(false), 1800); }
    catch { setError('Não foi possível copiar o link neste dispositivo.'); }
  };
  const pending = Number(data?.totals?.pending || 0);
  const paid = Number(data?.totals?.paid || 0);
  const approved = Number(data?.totals?.approved || 0);
  return (
    <section className="rounded-[22px] border border-white/[0.08] bg-[#111418] p-5 shadow-[0_14px_40px_rgba(0,0,0,0.16)] md:p-6">
      <div className="mb-5">
        <h2 className="text-sm font-semibold text-white">Indique e ganhe</h2>
        <p className="mt-1 text-xs text-stone-500">Ganhe 50 créditos na primeira assinatura paga e 30% das mensalidades por até 3 meses.</p>
      </div>
      {loading ? <p className="text-xs text-stone-500">Carregando seu link...</p> : error ? <p className="text-xs text-rose-400">{error}</p> : data && <>
        <div className="rounded-xl border border-white/[0.08] bg-[#0b0e12] p-3">
          <div className="mb-2 text-[10px] font-medium uppercase tracking-wider text-stone-600">Seu link exclusivo</div>
          <div className="flex flex-col gap-2 sm:flex-row">
            <input readOnly value={data.link} className="min-w-0 flex-1 rounded-lg border border-white/[0.07] bg-[#111418] px-3 py-2 text-xs text-stone-300 outline-none" />
            <button type="button" onClick={copy} className="rounded-lg bg-[#FF5A12] px-4 py-2 text-xs font-semibold text-white hover:bg-[#ff6a27]">{copied ? 'Copiado' : 'Copiar link'}</button>
          </div>
          <p className="mt-2 text-[10px] text-stone-600">Quem se cadastrar pelo link recebe 20% de desconto no primeiro mês. O desconto não acumula com outros cupons.</p>
        </div>
        <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="rounded-xl border border-white/[0.07] bg-[#0b0e12] p-3"><span className="text-[10px] text-stone-500">Indicações</span><strong className="mt-1 block text-xl text-white">{data.referrals.length}</strong></div>
          <div className="rounded-xl border border-white/[0.07] bg-[#0b0e12] p-3"><span className="text-[10px] text-stone-500">Comissões pendentes</span><strong className="mt-1 block text-xl text-white">{money(pending)}</strong></div>
          <div className="rounded-xl border border-white/[0.07] bg-[#0b0e12] p-3"><span className="text-[10px] text-stone-500">Comissões pagas</span><strong className="mt-1 block text-xl text-white">{money(paid + approved)}</strong></div>
        </div>
        <div className="mt-5">
          <h3 className="mb-2 text-xs font-semibold text-stone-300">Histórico de indicações</h3>
          {data.referrals.length ? <div className="divide-y divide-white/[0.06]">{data.referrals.map((row) => <div key={row.id} className="flex items-center justify-between gap-3 py-2 text-xs"><span className="text-stone-400">Indicação · {new Date(row.created_at).toLocaleDateString('pt-BR')}</span><span className={row.status === 'converted' ? 'text-emerald-400' : 'text-stone-500'}>{row.status === 'converted' ? 'Convertida' : 'Aguardando assinatura'}</span></div>)}</div> : <p className="text-xs text-stone-600">Você ainda não tem indicações.</p>}
        </div>
      </>}
    </section>
  );
}
