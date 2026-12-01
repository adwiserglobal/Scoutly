import type { LayoutId, StyleId } from './types';

export interface DemoLayoutOption {
  id: LayoutId;
  label: string;
  description: string;
}

export const DEMO_LAYOUT_OPTIONS: readonly DemoLayoutOption[] = [
  { id: 'classic', label: 'Clássico', description: 'Equilibrado, direto e versátil para negócios locais.' },
  { id: 'editorial', label: 'Editorial', description: 'Tipografia expressiva e apresentação com ritmo de revista.' },
  { id: 'immersive', label: 'Imersivo', description: 'Fotografia ampla e seções com presença visual.' },
  { id: 'centered', label: 'Centrado', description: 'Composição centralizada, leve e visual.' },
  { id: 'magazine', label: 'Revista', description: 'Imagem em destaque e narrativa editorial.' },
  { id: 'bento', label: 'Bento', description: 'Blocos assimétricos e informações em módulos.' },
  { id: 'clinic', label: 'Clínica', description: 'Clareza, confiança e serviços organizados para saúde.' },
  { id: 'hospitality', label: 'Gastronomia', description: 'Fotografia protagonista e apresentação acolhedora.' },
  { id: 'garage', label: 'Automotivo', description: 'Serviços em evidência e estrutura objetiva.' },
  { id: 'atelier', label: 'Ateliê', description: 'Composição sofisticada para beleza, moda e serviços autorais.' },
  { id: 'nature', label: 'Natural', description: 'Visual orgânico para bem-estar, pets e negócios naturais.' },
  { id: 'property', label: 'Imobiliário', description: 'Apresentação ampla e institucional para imóveis e serviços premium.' },
  { id: 'local', label: 'Negócio local', description: 'Estrutura comercial simples, clara e orientada a contato.' },
] as const;

interface DemoPrefabFamily {
  id: string;
  label: string;
  pattern: RegExp;
  layouts: readonly LayoutId[];
}

export const DEMO_PREFAB_FAMILIES: readonly DemoPrefabFamily[] = [
  {
    id: 'health',
    label: 'Saúde e clínicas',
    pattern: /cl[ií]nic|dent|odont|m[eé]dic|sa[uú]de|laborat|fisioter|psic[oó]|terap|nutri|oftal|dermat|hospital|consult[oó]rio|farm[aá]cia|medical|health|doctor|physician|dentist|pharmacy|optomet|chiropract/i,
    layouts: ['clinic', 'editorial', 'centered'],
  },
  {
    id: 'hospitality',
    label: 'Gastronomia e hospedagem',
    pattern: /restaurante|padaria|caf[eé]|lanchonete|pizza|hamb[uú]rguer|bar\\b|hotel|pousada|doceria|confeitaria|sorvet|churrasc|gastronom|bistr[oô]|buffet|restaurant|bakery|coffee|cafe|burger|motel|inn|cater/i,
    layouts: ['hospitality', 'immersive', 'magazine'],
  },
  {
    id: 'automotive',
    label: 'Automotivo e serviços técnicos',
    pattern: /oficina|mec[aâ]nic|autope[cç]a|automot|carro|moto|funilaria|pneu|lava[- ]?r[aá]pido|concession[aá]ria|serralheria|marcenaria|vidra[cç]aria|constru[cç][aã]o|mechanic|auto repair|car repair|automotive|tire|body shop|garage|plumb|electrician|contractor/i,
    layouts: ['garage', 'bento', 'classic'],
  },
  {
    id: 'atelier',
    label: 'Beleza, moda e serviços autorais',
    pattern: /sal[aã]o|beleza|est[eé]tica|barbearia|cabeleireiro|manicure|spa\\b|joalheria|moda|boutique|noiva|maquiagem|tatuagem|studio|est[uú]dio|beauty|salon|hair|barber|nail|jewelry|fashion|bridal|makeup|tattoo/i,
    layouts: ['atelier', 'magazine', 'editorial'],
  },
  {
    id: 'nature',
    label: 'Pet, bem-estar e natureza',
    pattern: /pet|veterin|flor|floricultura|jardin|nutri|pilates|crossfit|academia|yoga|ioga|creche|hortifruti|org[aâ]nic|natural|bem[- ]estar|veterinary|vet clinic|florist|garden|wellness|fitness|gym|yoga|organic|health food/i,
    layouts: ['nature', 'centered', 'immersive'],
  },
  {
    id: 'property',
    label: 'Imóveis e serviços profissionais',
    pattern: /imobili|corretor|arquitet|engenharia|advog|contab|seguro|consultoria|ag[eê]ncia|despach|financeir|construtora|real estate|realtor|architecture|engineering|law firm|lawyer|attorney|accountant|insurance|consulting|agency|financial/i,
    layouts: ['property', 'editorial', 'clinic'],
  },
  {
    id: 'local',
    label: 'Negócios locais',
    pattern: /./,
    layouts: ['local', 'classic', 'centered'],
  },
];

const STYLE_FAMILY: Record<string, readonly StyleId[]> = {
  health: ['clean', 'elegant', 'fresh'],
  hospitality: ['warm', 'elegant', 'bold'],
  automotive: ['bold', 'noir', 'clean'],
  atelier: ['elegant', 'warm', 'noir'],
  nature: ['fresh', 'warm', 'clean'],
  property: ['noir', 'elegant', 'clean'],
  local: ['clean', 'warm', 'bold'],
};

function hashOf(value: string) {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash);
}

export function selectDemoPrefab(category: string, businessName: string, variation = 0, avoid?: LayoutId) {
  const searchable = `${category} ${businessName}`;
  const family = DEMO_PREFAB_FAMILIES.find((item) => item.pattern.test(searchable)) || DEMO_PREFAB_FAMILIES[DEMO_PREFAB_FAMILIES.length - 1];
  const layouts = family.layouts;
  const seed = hashOf(`${family.id}|${businessName.toLocaleLowerCase('pt-BR')}|${category.toLocaleLowerCase('pt-BR')}`);
  let index = (seed + Math.max(0, Math.floor(variation))) % layouts.length;
  if (avoid && layouts[index] === avoid && layouts.length > 1) index = (index + 1) % layouts.length;
  return {
    id: family.id,
    label: family.label,
    layout: layouts[index],
    alternatives: layouts,
  };
}

export function selectDemoStyle(category: string, businessName: string, variation = 0): StyleId {
  const searchable = `${category} ${businessName}`;
  const family = DEMO_PREFAB_FAMILIES.find((item) => item.pattern.test(searchable)) || DEMO_PREFAB_FAMILIES[DEMO_PREFAB_FAMILIES.length - 1];
  const styles = STYLE_FAMILY[family.id] || STYLE_FAMILY.local;
  const seed = hashOf(`${family.id}|${businessName.toLocaleLowerCase('pt-BR')}|${category.toLocaleLowerCase('pt-BR')}`);
  return styles[(seed + Math.max(0, Math.floor(variation))) % styles.length];
}
