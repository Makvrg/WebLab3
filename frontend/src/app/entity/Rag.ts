import { RagIndexingStats, RagProgressEvent } from './RealtimeEvents';

export type RagAnswerStatus = 'ANSWERED' | 'PARTIAL' | 'NOT_FOUND';

export interface RagSourceMessage {
  messageId: number | string;
  author: string;
  date: string;
  quote: string;
  score?: number;
}

export interface RagQueryMeta {
  queryTokens: number;
  maxBgeTokens: number;
  wasSequentiallyChunked: boolean;
  segmentsCount: number;
  totalMatchedChunks: number;
}

export interface RagQueryResponse {
  status: RagAnswerStatus;
  answer: string;
  missingInfo: string | null;
  sources: RagSourceMessage[];
  meta?: RagQueryMeta;
}

export interface RagIndexStartResponse {
  jobId: string;
  status: string;
}

export interface RagLastIndexInfo extends Partial<RagIndexingStats> {
  lastIndexedAt?: string | null;
  originalFileName?: string | null;
  jobId?: string;
}

export interface RagStatsResponse {
  collection?: string;
  exists: boolean;
  pointsCount: number;
  vectorSize?: number | null;
  qdrantAvailable?: boolean;
  qdrantError?: string;
  lastIndexedAt?: string | null;
  periodStart?: string | null;
  periodEnd?: string | null;
  totalRawMessages?: number;
  cleanedCount?: number;
  chunkCount?: number;
  lastIndex?: RagLastIndexInfo | null;
  activeJob?: RagProgressEvent | null;
}
