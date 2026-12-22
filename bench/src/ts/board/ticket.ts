// The data of the board benchmark (the same as ticket/ticket.go).

export interface Due {
  date: string;
  time: string;
}

export interface Ticket {
  id: string;
  title: string;
  status: string;
  priority: number;
  progress: number;
  people: string[];
  labels: string[];
  parent: string;
  due: Due | null;
  created: number;
  updated: number;
}

export interface Person {
  name: string;
  color: string;
}

export const statuses = ["open", "active", "review", "done"];
const labels = ["設計", "backend", "画面", "docs", "調査", "release"];
const subjects = ["ログイン画面の文言を直す", "Export button does nothing", "請求書の PDF が文字化けする", "Update the dependencies", "検索の結果を新しい順に並べる", "Slow query on the report page"];

const statusLabels: Record<string, string> = { open: "未着手", active: "進行中", review: "確認待ち", done: "完了" };

export const people: Record<string, Person> = {
  aoi: { name: "葵", color: "teal" },
  ben: { name: "Ben", color: "navy" },
  chika: { name: "千佳", color: "plum" },
  dev: { name: "Dev", color: "olive" },
  emi: { name: "絵美", color: "coral" },
};

const peopleIDs = ["aoi", "ben", "chika", "dev", "emi"];

const today = "2026-06-15";

/** n tickets, the same ones each time. */
export function make(n: number): Ticket[] {
  const ts: Ticket[] = [];
  for (let i = 0; i < n; i++) {
    const t: Ticket = {
      id: "T-" + (1000 + i),
      title: subjects[i % subjects.length] + " #" + i,
      status: statuses[i % statuses.length],
      priority: i % 3,
      progress: (i * 7) % 101,
      people: [peopleIDs[i % 5]],
      labels: [labels[i % 6], labels[(i + 2) % 6]],
      parent: "",
      due: null,
      created: 1780000000 + i * 60,
      updated: 1780000000 + i * 3600,
    };
    if (i % 2 === 0) t.people.push(peopleIDs[(i + 2) % 5]);
    if (i % 3 !== 0) t.due = { date: "2026-06-" + (10 + (i % 20)), time: 10 + (i % 12) + ":30" };
    if (i % 4 === 3) t.parent = ts[i - 3].id;
    ts.push(t);
  }
  return ts;
}

/** The tickets whose title or labels contain query, oldest first, or newest first. */
export function visible(ts: Ticket[], query: string, desc: boolean): Ticket[] {
  const q = query.trim().toLowerCase();
  const out = ts.filter((t) => q === "" || t.title.toLowerCase().includes(q) || t.labels.includes(q));
  return out.sort((a, b) => (desc ? b.updated - a.updated : a.updated - b.updated));
}

/** ts with the ticket id moved to its next status. */
export function advance(ts: Ticket[], id: string): Ticket[] {
  return ts.map((t) => (t.id === id ? { ...t, status: statuses[(statuses.indexOf(t.status) + 1) % statuses.length] } : t));
}

export const statusLabel = (status: string): string => statusLabels[status];

/** How many tickets have each ticket as their parent. */
export function children(ts: Ticket[]): Record<string, number> {
  const n: Record<string, number> = {};
  for (const t of ts) if (t.parent) n[t.parent] = (n[t.parent] ?? 0) + 1;
  return n;
}

/** Whether d is over, near or later. */
export function dueState(d: Due): string {
  if (d.date < today) return "over";
  return d.date <= "2026-06-18" ? "near" : "later";
}

/** The date without the year of today. */
export function dueText(d: Due): string {
  const s = d.date.startsWith(today.slice(0, 5)) ? d.date.slice(5) : d.date;
  const [m, day] = s.split("-");
  return m.replace(/^0/, "") + "月" + (day ?? "").replace(/^0/, "") + "日";
}
