import { useEffect, useState } from 'react';
import { auth } from './firebase';

type Row = {
  id: string; billing_cycle: number; currency: string; invoice_paid_amount: number; stripe_invoice_id: string; referrer_user_uid: string; referred_user_uid: string;
  commission_amount: number; status: string; created_at: string; paid_at?: string | null;
  payout_reference?: string | null; referrer?: { email?: string | null; display_name?: string | null } | null;
  referred?: { email?: string | null; display_name?: string | null } | null;
};
type Data = { commissions: Row[]; attributions: any[] };
const money = (n: number, currency: string) => (Number(n || 0) / 100).toLocaleString('pt-BR', { style: 'currency', currency: (currency || 'brl').toUpperCase() });
export default function ReferralsView() {
  const [data, setData] = useState<Data>({ commissions: [], attributions: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [reference, setReference] = useState<Record<string, string>>({});
  async function request(method: 'GET' | 'PATCH', body?: any) {
    const token = await auth.currentUser?.getIdToken();
    if (!token) throw new Error('Sessão interna expirada.');
    const response = await fetch('/api/referrals', { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const json = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(json.error || 'Falha ao consultar indicações.');
    return json;
  }
  async function load() {
    setLoading(true); setError('');
    try { setData(await request('GET')); } catch (e: any) { setError(e.message || 'Erro ao carregar.'); }
    finally { setLoading(false); }
  }
  useEffect(() => { void load(); }, []);
  async function markPaid(row: Row) {
    setBusy(row.id); setError('');
    try { await request('PATCH', { id: row.id, payoutReference: reference[row.id] || '' }); await load(); }
    catch (e: any) { setError(e.message || 'Não foi possível registrar o pagamento.'); }
    finally { setBusy(''); }
  }
  const pending = data.commissions.filter(x => x.status === 'pending');
  const paid = data.commissions.filter(x => x.status === 'paid');
  return <div>
    <div className="page-heading"><div><span className="eyebrow">CRESCIMENTO</span><h1>Indicações</h1><p>Comissões geradas, indicações convertidas e controle de repasses.</p></div><button className="secondary-button" onClick={() => void load()}>Atualizar</button></div>
    {error && <div className="error-box">{error}</div>}
    <div className="metrics-grid">
      <div className="metric-card"><div className="metric-copy"><span>Indicações</span><strong>{data.attributions.length}</strong><small>Cadastros atribuídos</small></div></div>
      <div className="metric-card"><div className="metric-copy"><span>Comissões pendentes</span><strong>{pending.length}</strong><small>{money(pending.reduce((a,x)=>a+x.commission_amount,0),'brl')}</small></div></div>
      <div className="metric-card"><div className="metric-copy"><span>Comissões pagas</span><strong>{paid.length}</strong><small>{money(paid.reduce((a,x)=>a+x.commission_amount,0),'brl')}</small></div></div>
    </div>
    <section className="panel" style={{ marginTop: 20 }}>
      <div className="panel-head"><div><h2>Comissões</h2><p>30% do valor pago, limitado aos três primeiros ciclos.</p></div></div>
      {loading ? <div className="empty-mini">Carregando...</div> : <div className="list">
        {data.commissions.map(row => <div key={row.id} className="list-row" style={{ cursor: 'default' }}>
          <div className="list-main"><strong>{row.referrer?.display_name || row.referrer?.email || row.referrer_user_uid}</strong><span>Indicado: {row.referred?.display_name || row.referred?.email || row.referred_user_uid} · ciclo {row.billing_cycle}/3</span><span>Fatura {row.stripe_invoice_id} · {money(row.invoice_paid_amount,row.currency)}</span></div>
          <div className="list-meta"><strong>{money(row.commission_amount,row.currency)}</strong><span className={row.status === 'paid' ? 'pill success' : 'pill warning'}>{row.status === 'paid' ? 'Pago' : row.status === 'reversed' ? 'Estornado' : row.status === 'approved' ? 'Aprovado' : 'Pendente'}</span>
            {row.status !== 'paid' && row.status !== 'reversed' && <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}><input aria-label="Referência do repasse" placeholder="PIX / comprovante" value={reference[row.id] || ''} onChange={e=>setReference(v=>({...v,[row.id]:e.target.value}))} /><button className="primary-button" disabled={busy===row.id} onClick={()=>void markPaid(row)}>{busy===row.id?'Salvando...':'Marcar pago'}</button></div>}
          </div>
        </div>)}
        {!data.commissions.length && <div className="empty-mini">Nenhuma comissão registrada ainda.</div>}
      </div>}
    </section>
  </div>;
}
