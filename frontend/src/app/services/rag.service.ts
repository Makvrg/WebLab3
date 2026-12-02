import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';
import {
  RagIndexStartResponse,
  RagQueryResponse,
  RagStatsResponse,
} from '../entity/Rag';
import { RagProgressEvent } from '../entity/RealtimeEvents';
import { RAG_URL } from './api.constants';

@Injectable({ providedIn: 'root' })
export class RagService {
  private readonly http: HttpClient = inject(HttpClient);

  getStats(): Observable<RagStatsResponse> {
    return this.http.get<RagStatsResponse>(`${RAG_URL}/stats`);
  }

  getJobStatus(jobId: string): Observable<RagProgressEvent> {
    return this.http.get<RagProgressEvent>(
      `${RAG_URL}/jobs/${encodeURIComponent(jobId)}`
    );
  }

  startIndexing(file: File, recreate: boolean): Observable<RagIndexStartResponse> {
    const formData = new FormData();
    formData.append('file', file, file.name);
    formData.append('recreate', recreate ? 'true' : 'false');

    return this.http.post<RagIndexStartResponse>(`${RAG_URL}/index`, formData);
  }

  askQuestion(question: string): Observable<RagQueryResponse> {
    return this.http.post<RagQueryResponse>(`${RAG_URL}/query`, { question });
  }
}
