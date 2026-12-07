import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  Activity, AlertTriangle, BarChart3, BrainCircuit, CheckCircle2, ChevronDown,
  MessageCircle, RefreshCw, Send, Sparkles, Target, Users, WandSparkles,
} from 'lucide-react';
import { askInternalInsights, fetchInternalInsights } from './api';

type Period = 7 | 30 | 90;
type ChatItem = { role: 'user' | 'assistant'; content: string };
type Delta = { current: number; previous: number; changePct: number | null };

interface InsightsData {
  generatedAt: string;
  windowDays: number;
  dataCoverage: { available: number; missing: string[] };
  overview: {
    totalUsers: number; newUsers: Delta; active7d: number; active30d: number;
    activeInPeriod: number; activeRate30dPct: number | null; paidUsers: number;
    paidSharePct: number | null; manualAccess: { total: number; expired: number; withoutEndDate: number };
    trialUsers: number; pastDueUsers: number; cancelAtPeriodEnd: number;
  };
  adoption: {
    searches: number; searchingUsers: number; businessOpens: number; openingUsers: number;
    pipelineAdds: number; pipelineUsers: number; favoriteAdds: number; favoriteUsers: number;
    whatsappClicks: number; whatsappUsers: number; aiConversations: number; aiUsers: number;
    generatedMessages: number; activatedNewUsers: number; activationRatePct: number | null;
  };
  funnel: Array<{ stage: string; users: number; sharePct: number | null }>;
  plans: Array<{ plan: string; subscribers: number; status: string }>;
  billingFunnel: {
    plansViewed: number; planViewUsers: number;
    checkoutStarted: number; checkoutUsers: number;
    checkoutCompleted: number; completedUsers: number;
    checkoutCancelled: number; cancelledUsers: number;
    viewToCheckoutPct: number | null; checkoutToPaidPct: number | null;
  };
  proEmailCampaign: {
    clickedUsers: number;
    checkoutUsers: number;
    paidUsers: number;
    recipients: Array<{
      userUid: string;
      email: string | null;
      displayName: string | null;
      clickedAt: string | null;
      checkoutAt: string | null;
      paidAt: string | null;
    }>;
  };
  pipeline: {
    total: number; worked: number; won: number; conversionPct: number | null;
    withoutWebsite: number; stages: Array<{ status: string; count: number }>;
  };
  categories: Array<{ label: string; count: number }>;
  feedback: {
    total: number; positive: number; negative: number; negativePct: number | null;
    issues: Array<{ issue: string; count: number }>;
  };
  support: {
    total: number; open: number; urgentOpen: number; averageResolutionHours: number | null;
    categories: Array<{ category: string; count: number }>;
  };
  agentic: {
    runs: number; completed: number; failed: number; cancelled: number;
    successRatePct: number | null; foundBusinesses: number; savedBusinesses: number;
  };
  demoSites: { created: number; published: number; views: number };
  onboarding: { completed: number; tutorialCompleted: number; completionPct: number | null };
  trends: Array<{ label: string; signups: number; searches: number; opens: number; pipelineAdds: number }>;
  recommendations: Array<{ priority: 'high' | 'medium' | 'low'; title: string; detail: string }>;
  aiAnalysis: string;
}

const number = (value: number) => new Intl.NumberFormat('pt-BR').format(value);
const percent = (value: number | null) => value === null ? 'Sem base' : String(value) + '%';
const planName = (value: string) => (({ go: 'Go', pro: 'Pro', agency: 'Agency', trial: 'Trial' } as Record<string, string>)[value] || value);
const stageName = (value: string) => (({
  NOVO: 'Novo', CONTATADO: 'Contatado', EM_NEGOCIACAO: 'Em negociação',
  FECHADO: 'Fechado', PERDIDO: 'Perdido', ARQUIVADO: 'Arquivado',
} as Record<string, string>)[value] || value);
const priorityName = (value: string) => (({
  high: 'Prioridade alta', medium: 'Prioridade média', low: 'Acompanhar',
} as Record<string, string>)[value] || value);

function Metric({ label, value, detail, icon: Icon, tone = 'neutral' }: {
  label: string; value: string; detail: string; icon: any;
  tone?: 'neutral' | 'orange' | 'green' | 'purple';
}) {
  return (
    <article className="insights-metric">
      <span className={'insights-metric-icon ' + tone}><Icon size={17} /></span>
      <div className="insights-metric-body">
        <span>{label}</span><strong>{value}</strong><small>{detail}</small>
      </div>
    </article>
  );
}

function Panel({ title, subtitle, icon: Icon, children, className = '' }: {
  title: string; subtitle?: string; icon: any; children: ReactNode; className?: string;
}) {
  return (
    <section className={'insights-panel ' + className}>
      <header className="insights-panel-head">
        <div className="insights-panel-heading-icon"><Icon size={16} /></div>
        <div><h2>{title}</h2>{subtitle && <p>{subtitle}</p>}</div>
      </header>
      <div className="insights-panel-body">{children}</div>
    </section>
  );
}

const SERIES = [
  { key: 'signups', label: 'Cadastros', color: 'orange' },
  { key: 'searches', label: 'Buscas', color: 'blue' },
  { key: 'opens', label: 'Aberturas', color: 'green' },
  { key: 'pipelineAdds', label: 'Pipeline', color: 'purple' },
] as const;

export default function InsightsView() {
  const [period, setPeriod] = useState<Period>(30);
  const [data, setData] = useState<InsightsData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [refreshKey, setRefreshKey] = useState(0);
  const [chat, setChat] = useState<ChatItem[]>([{
    role: 'assistant',
    content: 'Sou a analista do Scoutly. Posso cruzar aquisição, ativação, uso dos recursos, pipeline, feedbacks e assinaturas para ajudar a decidir o que fazer a seguir. Minhas respostas usam os indicadores agregados do período selecionado.',
  }]);
  const [question, setQuestion] = useState('');
  const [sending, setSending] = useState(false);
  const chatEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setData(null);
    setChat([{
      role: 'assistant',
      content: 'Sou a analista do Scoutly. Posso cruzar aquisição, ativação, uso dos recursos, pipeline, feedbacks e assinaturas para ajudar a decidir o que fazer a seguir. Minhas respostas usam os indicadores agregados do período selecionado.',
    }]);
  }, [period]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    fetchInternalInsights(period)
      .then((result) => { if (!cancelled) setData(result as InsightsData); })
      .catch((err: any) => { if (!cancelled) setError(err?.message || 'Não foi possível carregar os indicadores.'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [period, refreshKey]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [chat, sending]);

  const maxTrend = useMemo(() => {
    if (!data?.trends?.length) return 1;
    return Math.max(1, ...data.trends.flatMap((row) => SERIES.map((series) => Number(row[series.key]) || 0)));
  }, [data]);

  const sendQuestion = async (event?: FormEvent, prompt?: string) => {
    event?.preventDefault();
    const message = String(prompt ?? question).trim();
    if (!message || sending) return;
    const history = chat.slice(-8);
    setChat((current) => [...current, { role: 'user', content: message }]);
    setQuestion('');
    setSending(true);
    try {
      const result = await askInternalInsights(message, history, period);
      setChat((current) => [...current, { role: 'assistant', content: result.reply }]);
    } catch (err: any) {
      setChat((current) => [...current, {
        role: 'assistant',
        content: err?.message || 'Não consegui consultar os indicadores agora. Tente novamente.',
      }]);
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="insights-page">
      <div className="page-heading insights-heading">
        <div>
          <span className="eyebrow">INTELIGÊNCIA DE NEGÓCIO</span>
          <h1>Comportamento dos clientes</h1>
          <p>Entenda o que as pessoas fazem no Scoutly e onde vale agir primeiro.</p>
        </div>
        <div className="insights-toolbar">
          <label className="insights-period">
            <span>Período</span>
            <select value={period} onChange={(event) => setPeriod(Number(event.target.value) as Period)}>
              <option value={7}>Últimos 7 dias</option>
              <option value={30}>Últimos 30 dias</option>
              <option value={90}>Últimos 90 dias</option>
            </select>
            <ChevronDown size={13} />
          </label>
          <button className="ghost-button" type="button" onClick={() => setRefreshKey((value) => value + 1)} disabled={loading}>
            <RefreshCw size={14} className={loading ? 'spin' : ''} /> Atualizar
          </button>
        </div>
      </div>

      {error && <div className="error-box insights-error">{error}</div>}
      {loading && !data ? (
        <div className="screen-loader"><RefreshCw className="spin" /> Analisando os dados do Scoutly...</div>
      ) : data ? (
        <>
          <div className="insights-statusline">
            <span><span className="status-dot" /> Dados internos consolidados</span>
            <small>Atualizado em {new Date(data.generatedAt).toLocaleString('pt-BR')}</small>
          </div>

          <div className="insights-metrics-grid">
            <Metric label="Clientes cadastrados" value={number(data.overview.totalUsers)}
              detail={number(data.overview.newUsers.current) + ' novos no período'} icon={Users} tone="orange" />
            <Metric label="Ativos nos últimos 7 dias" value={number(data.overview.active7d)}
              detail={number(data.overview.active30d) + ' ativos em 30 dias'} icon={Activity} tone="green" />
            <Metric label="Clientes pagantes" value={number(data.overview.paidUsers)}
              detail={number(data.overview.manualAccess.total) + ' acessos manuais; ' + number(data.overview.manualAccess.expired) + ' vencidos'} icon={Target} />
            <Metric label="Ativação de novos clientes" value={percent(data.adoption.activationRatePct)}
              detail={number(data.adoption.activatedNewUsers) + ' de ' + number(data.overview.newUsers.current) + ' novos usuários'} icon={Sparkles} tone="purple" />
          </div>

          <Panel title="Leitura da IA" subtitle={'Diagnóstico executivo com base nos indicadores dos últimos ' + data.windowDays + ' dias'} icon={BrainCircuit} className="insights-ai-panel">
            <div className="insights-ai-copy">{data.aiAnalysis}</div>
            <div className="insights-ai-foot">
              <span><Sparkles size={13} /> Análise gerada a partir de dados agregados</span>
              <span>{data.dataCoverage.available}/{data.dataCoverage.available + data.dataCoverage.missing.length} fontes consultadas</span>
            </div>
            {data.dataCoverage.missing.length > 0 && (
              <div className="insights-data-warning"><AlertTriangle size={14} />
                Algumas fontes não responderam: {data.dataCoverage.missing.join(', ')}. A leitura pode estar incompleta.
              </div>
            )}
          </Panel>

          <div className="insights-recommendations">
            <div className="insights-section-title">
              <div><span className="eyebrow">PRÓXIMAS AÇÕES</span><h2>Onde agir primeiro</h2></div>
              <span>Recomendações baseadas nos sinais atuais</span>
            </div>
            <div className="insights-recommendation-grid">
              {data.recommendations.map((item, index) => (
                <article key={item.title + '-' + index} className={'insights-recommendation ' + item.priority}>
                  <div className="insights-recommendation-top">
                    <span className={'insights-priority ' + item.priority}>{priorityName(item.priority)}</span>
                    <span className="insights-recommendation-index">0{index + 1}</span>
                  </div>
                  <h3>{item.title}</h3><p>{item.detail}</p>
                </article>
              ))}
            </div>
          </div>

          <div className="insights-content-grid">
            <Panel title="Ritmo de atividade" subtitle="Volume diário ou semanal de ações registradas" icon={BarChart3} className="insights-trends-panel">
              <div className="insights-legend">
                {SERIES.map((item) => <span key={item.key}><i className={item.color} />{item.label}</span>)}
              </div>
              <div className="insights-chart">
                {data.trends.slice(-18).map((row, index) => (
                  <div className="insights-chart-column" key={row.label + '-' + index}>
                    <div className="insights-chart-bars">
                      {SERIES.map((series) => {
                        const value = Number(row[series.key]) || 0;
                        const height = value > 0 ? Math.max(4, (value / maxTrend) * 100) : 0;
                        return <span key={series.key} className={'insights-bar ' + series.color}
                          style={{ height: String(height) + '%' }} title={series.label + ': ' + value} />;
                      })}
                    </div>
                    <small>{row.label}</small>
                  </div>
                ))}
              </div>
              <div className="insights-chart-caption">As barras comparam volume, não usuários únicos. Os totais estão nos indicadores abaixo.</div>
            </Panel>

            <Panel title="Adoção por etapa" subtitle="Usuários únicos que realizaram cada ação no período" icon={Target}>
              <div className="insights-stage-list">
                {data.funnel.map((row, index) => (
                  <div className="insights-stage" key={row.stage}>
                    <div className="insights-stage-top">
                      <span><i>{index + 1}</i>{row.stage}</span><strong>{number(row.users)}</strong>
                    </div>
                    <div className="insights-progress"><span style={{ width: String(Math.min(100, row.sharePct || 0)) + '%' }} /></div>
                    <small>{index === 0 ? 'Base de usuários que pesquisaram' : percent(row.sharePct) + ' dos que pesquisaram'}</small>
                  </div>
                ))}
              </div>
              <div className="insights-note">As etapas representam ações observadas no mesmo período. Não significam necessariamente uma sequência percorrida pela mesma pessoa.</div>
            </Panel>

            <Panel title="Uso dos recursos" subtitle="Ações realizadas e clientes que usaram cada recurso" icon={Activity}>
              <div className="insights-usage-list">
                <div><span>Buscas realizadas</span><strong>{number(data.adoption.searches)}</strong><small>{number(data.adoption.searchingUsers)} clientes</small></div>
                <div><span>Negócios abertos</span><strong>{number(data.adoption.businessOpens)}</strong><small>{number(data.adoption.openingUsers)} clientes</small></div>
                <div><span>Adições ao pipeline</span><strong>{number(data.adoption.pipelineAdds)}</strong><small>{number(data.adoption.pipelineUsers)} clientes</small></div>
                <div><span>Favoritos adicionados</span><strong>{number(data.adoption.favoriteAdds)}</strong><small>{number(data.adoption.favoriteUsers)} clientes</small></div>
                <div><span>Cliques no WhatsApp</span><strong>{number(data.adoption.whatsappClicks)}</strong><small>{number(data.adoption.whatsappUsers)} clientes</small></div>
                <div><span>Conversas com a IA</span><strong>{number(data.adoption.aiConversations)}</strong><small>{number(data.adoption.aiUsers)} clientes</small></div>
                <div><span>Mensagens geradas</span><strong>{number(data.adoption.generatedMessages)}</strong><small>Abordagem comercial</small></div>
              </div>
            </Panel>

            <Panel title="Segmentos mais procurados" subtitle="Categorias registradas em buscas no período" icon={BarChart3}>
              <div className="insights-category-list">
                {data.categories.map((item) => {
                  const max = Math.max(1, ...data.categories.map((category) => category.count));
                  return (
                    <div className="insights-category-row" key={item.label}>
                      <div><span>{item.label}</span><strong>{number(item.count)}</strong></div>
                      <div className="insights-progress"><span style={{ width: String((item.count / max) * 100) + '%' }} /></div>
                    </div>
                  );
                })}
                {data.categories.length === 0 && <div className="insights-empty">Ainda não há buscas suficientes para destacar segmentos.</div>}
              </div>
            </Panel>

            <Panel title="Planos e assinaturas" subtitle="Assinaturas pagas com status ativo" icon={Target}>
              <div className="insights-plan-list">
                {data.plans.length === 0 && <div className="insights-empty">Nenhuma assinatura paga nesta leitura.</div>}
                {data.plans.map((plan) => (
                  <div className="insights-plan-row" key={plan.plan}>
                    <div><strong>{planName(plan.plan)}</strong><small>{plan.status}</small></div>
                    <strong>{number(plan.subscribers)}</strong>
                  </div>
                ))}
              </div>
              <div className="insights-mini-stats">
                <div><span>Trial / gratuito</span><strong>{number(data.overview.trialUsers)}</strong></div>
                <div><span>Pagamento pendente</span><strong>{number(data.overview.pastDueUsers)}</strong></div>
                <div><span>Cancelamento ao fim do ciclo</span><strong>{number(data.overview.cancelAtPeriodEnd)}</strong></div>
              </div>
              <div className="insights-note">
                Existem {number(data.overview.manualAccess.total)} concessões manuais de planos pagos, das quais {number(data.overview.manualAccess.expired)} têm período encerrado e {number(data.overview.manualAccess.withoutEndDate)} não têm data de término. Elas não entram na contagem de clientes pagantes.
                O banco não registra valores monetários confiáveis para todas as assinaturas; esta visão não estima MRR nem faturamento.
              </div>
            </Panel>

            <Panel title="Funil de vendas" subtitle="Da visualização dos planos à confirmação do pagamento" icon={Target}>
              <div className="insights-feature-grid">
                <div><strong>{number(data.billingFunnel.plansViewed)}</strong><span>Visualizações de planos</span><small>{number(data.billingFunnel.planViewUsers)} clientes</small></div>
                <div><strong>{number(data.billingFunnel.checkoutStarted)}</strong><span>Checkouts iniciados</span><small>{number(data.billingFunnel.checkoutUsers)} clientes</small></div>
                <div><strong>{number(data.billingFunnel.checkoutCompleted)}</strong><span>Checkouts confirmados</span><small>{number(data.billingFunnel.completedUsers)} clientes</small></div>
                <div><strong>{percent(data.billingFunnel.viewToCheckoutPct)}</strong><span>Planos para checkout</span></div>
                <div><strong>{percent(data.billingFunnel.checkoutToPaidPct)}</strong><span>Checkout para confirmação</span></div>
                <div><strong>{number(data.billingFunnel.checkoutCancelled)}</strong><span>Checkouts cancelados</span><small>{number(data.billingFunnel.cancelledUsers)} clientes</small></div>
              </div>
              <div className="insights-note">
                Visualizações contam quando a tela de planos abre. Checkouts iniciados contam quando a Stripe cria a sessão. A confirmação é registrada quando o usuário retorna autenticado ao Scoutly; por isso, pode ficar abaixo do número real de pagamentos até a conciliação com a Stripe.
              </div>
            </Panel>

            <Panel title="Campanha Pro por e-mail" subtitle="Atribuição individual do link até o pagamento confirmado na Stripe" icon={Send}>
              <div className="insights-feature-grid">
                <div><strong>{number(data.proEmailCampaign.clickedUsers)}</strong><span>Clicaram no e-mail</span><small>Usuários únicos</small></div>
                <div><strong>{number(data.proEmailCampaign.checkoutUsers)}</strong><span>Chegaram ao checkout</span><small>Usuários únicos</small></div>
                <div><strong>{number(data.proEmailCampaign.paidUsers)}</strong><span>Compraram o Pro</span><small>Pagamento confirmado</small></div>
                <div><strong>{percent(data.proEmailCampaign.clickedUsers > 0 ? Math.round((data.proEmailCampaign.paidUsers / data.proEmailCampaign.clickedUsers) * 100) : null)}</strong><span>Conversão do clique à compra</span></div>
              </div>
              <div className="insights-campaign-list">
                {data.proEmailCampaign.recipients.length === 0 ? (
                  <div className="insights-empty">Ainda não há cliques registrados nesta campanha.</div>
                ) : data.proEmailCampaign.recipients.map((recipient) => (
                  <div className="insights-campaign-row" key={recipient.userUid}>
                    <div className="insights-campaign-person">
                      <strong>{recipient.displayName || recipient.email || recipient.userUid.slice(0, 10)}</strong>
                      {recipient.email && <small>{recipient.email}</small>}
                    </div>
                    <div className="insights-campaign-stages">
                      <span className={recipient.clickedAt ? 'done' : ''}>Clique {recipient.clickedAt ? new Date(recipient.clickedAt).toLocaleString('pt-BR') : '—'}</span>
                      <span className={recipient.checkoutAt ? 'done' : ''}>Checkout {recipient.checkoutAt ? new Date(recipient.checkoutAt).toLocaleString('pt-BR') : '—'}</span>
                      <span className={recipient.paidAt ? 'done' : ''}>Compra {recipient.paidAt ? new Date(recipient.paidAt).toLocaleString('pt-BR') : '—'}</span>
                    </div>
                    <strong className={'insights-campaign-status ' + (recipient.paidAt ? 'paid' : recipient.checkoutAt ? 'checkout' : 'clicked')}>
                      {recipient.paidAt ? 'Comprou' : recipient.checkoutAt ? 'No checkout' : 'Clicou'}
                    </strong>
                  </div>
                ))}
              </div>
              <div className="insights-note">A lista mostra contas que visitaram o link individual. Sistemas de segurança de e-mail podem abrir links automaticamente, então o clique representa uma visita registrada, não prova absoluta de interação humana. A compra só aparece após a confirmação autenticada da sessão de pagamento ou do webhook da Stripe.</div>
            </Panel>

            <Panel title="Pipeline dos clientes" subtitle="Situação atual dos leads salvos" icon={Target}>
              <div className="insights-pipeline-summary">
                <div><strong>{number(data.pipeline.total)}</strong><span>Empresas salvas</span></div>
                <div><strong>{percent(data.pipeline.conversionPct)}</strong><span>Fechamento sobre leads trabalhados</span></div>
              </div>
              <div className="insights-pipeline-list">
                {data.pipeline.stages.map((row) => (
                  <div key={row.status}><span>{stageName(row.status)}</span><strong>{number(row.count)}</strong></div>
                ))}
              </div>
              <div className="insights-note">{number(data.pipeline.withoutWebsite)} leads salvos não têm site registrado. A taxa usa o estágio atual, não o histórico de movimentação.</div>
            </Panel>

            <Panel title="Feedbacks e suporte" subtitle="Sinais de atrito reportados" icon={MessageCircle}>
              <div className="insights-feedback-summary">
                <div><strong>{number(data.feedback.total)}</strong><span>Feedbacks</span></div>
                <div><strong>{number(data.feedback.positive)}</strong><span>Positivos</span></div>
                <div><strong>{number(data.feedback.negative)}</strong><span>Negativos</span></div>
              </div>
              <div className="insights-list">
                {data.feedback.issues.map((issue) => (
                  <div key={issue.issue}><span>{issue.issue}</span><strong>{number(issue.count)}</strong></div>
                ))}
                {data.feedback.issues.length === 0 && <div className="insights-empty">Ainda não há problemas recorrentes reportados.</div>}
              </div>
              <div className="insights-mini-stats">
                <div><span>Tickets abertos</span><strong>{number(data.support.open)}</strong></div>
                <div><span>Prioridade alta / urgente</span><strong>{number(data.support.urgentOpen)}</strong></div>
                <div><span>Tempo médio de resolução</span><strong>{data.support.averageResolutionHours === null ? '—' : String(data.support.averageResolutionHours) + ' h'}</strong></div>
              </div>
            </Panel>

            <Panel title="Agentic e sites demonstrativos" subtitle="Uso e resultado das ferramentas avançadas" icon={WandSparkles}>
              <div className="insights-feature-grid">
                <div><strong>{number(data.agentic.runs)}</strong><span>Execuções Agentic</span></div>
                <div><strong>{percent(data.agentic.successRatePct)}</strong><span>Sucesso registrado</span></div>
                <div><strong>{number(data.agentic.foundBusinesses)}</strong><span>Empresas encontradas</span></div>
                <div><strong>{number(data.agentic.savedBusinesses)}</strong><span>Empresas salvas</span></div>
                <div><strong>{number(data.agentic.failed)}</strong><span>Falhas</span></div>
                <div><strong>{number(data.demoSites.views)}</strong><span>Visualizações dos sites criados no período</span></div>
              </div>
              <div className="insights-note">Sites criados: {number(data.demoSites.created)} · publicados: {number(data.demoSites.published)}. Conclusão do onboarding: {percent(data.onboarding.completionPct)}.</div>
            </Panel>
          </div>

          <section className="insights-chat-panel">
            <header className="insights-chat-head">
              <div className="insights-chat-avatar"><BrainCircuit size={19} /></div>
              <div>
                <span className="eyebrow">SCOUTLY ANALYST</span>
                <h2>Converse com seus dados</h2>
                <p>Pergunte sobre comportamento, retenção, produto, aquisição e prioridades.</p>
              </div>
              <span className="insights-chat-secure"><CheckCircle2 size={13} /> Contexto agregado</span>
            </header>
            <div className="insights-chat-messages">
              {chat.map((item, index) => (
                <div key={item.role + '-' + index} className={'insights-chat-message ' + item.role}>
                  <div className="insights-chat-message-label">{item.role === 'assistant' ? 'Scoutly Analyst' : 'Você'}</div>
                  <p>{item.content}</p>
                </div>
              ))}
              {sending && <div className="insights-chat-message assistant pending"><span className="insights-thinking"><i /><i /><i /></span> Cruzando os indicadores...</div>}
              <div ref={chatEndRef} />
            </div>
            <div className="insights-chat-prompts">
              {[
                'O que está reduzindo a ativação dos clientes?',
                'Quais recursos devo priorizar agora?',
                'Quais sinais de risco de cancelamento aparecem?',
              ].map((prompt) => (
                <button key={prompt} type="button" onClick={() => void sendQuestion(undefined, prompt)} disabled={sending}>{prompt}</button>
              ))}
            </div>
            <form className="insights-chat-composer" onSubmit={(event) => void sendQuestion(event)}>
              <input value={question} onChange={(event) => setQuestion(event.target.value)}
                placeholder="Faça uma pergunta sobre o comportamento dos clientes..." maxLength={1800} disabled={sending} />
              <button className="primary-button" type="submit" disabled={!question.trim() || sending}><Send size={14} /> Enviar</button>
            </form>
            <p className="insights-chat-disclaimer">A IA consulta os indicadores agregados do período selecionado. Ela não acessa conversas privadas, dados pessoais, nem executa ações administrativas.</p>
          </section>
        </>
      ) : null}
    </div>
  );
}
