// Types for the local adaptation of Project Tracker's model.mjs.
export type Status = 'todo' | 'doing' | 'blocked' | 'done' | 'dropped';
export interface Point { x: number; y: number }
export interface Step {
  id: string; title: string; status: Status; note: string[];
  x: number | null; y: number | null;
  line: number; end: number; implicit: boolean;
  prev: string[]; next: string[];
}
export interface Edge { from: string; to: string; label: string; line: number }
export interface Problem { line: number; msg: string; warn?: boolean }
export interface Chart {
  title: string; titleLine: number;
  nodes: Step[]; byId: Map<string, Step>;
  edges: Edge[]; arrows: Edge[];
  errors: Problem[]; limit: string;
}
export type Patch = Partial<Pick<Step, 'title' | 'status' | 'x' | 'y'>> & { note?: string };

export const STATUSES: readonly Status[];
export const MAX_COORD: number, GAP_X: number, GAP_Y: number;
export function parse(text: string): Chart;
export function summary(doc: Chart): { count: Record<Status, number>; total: number; live: number; pct: number };
export function layout(doc: Chart): Map<string, Point>;
export function updateNode(text: string, id: string, patch: Patch): string;
export function addNode(text: string, data?: Patch & { after?: string; id?: string }): { text: string; id: string };
export function removeNode(text: string, id: string, opts?: { reconnect?: boolean }): string;
export function setPositions(text: string, pos: Map<string, Point>): string;
export function clearPositions(text: string): string;
export function addEdge(text: string, from: string, to: string, label?: string): string;
export function removeEdge(text: string, from: string, to: string): string;
export function setEdgeLabel(text: string, from: string, to: string, label: string): string;
export function setTitle(text: string, title: string): string;
