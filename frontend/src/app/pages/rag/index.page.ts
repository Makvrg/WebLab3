import {
  Component,
  DestroyRef,
  OnInit,
  PLATFORM_ID,
  Signal,
  TransferState,
  WritableSignal,
  computed,
  inject,
  makeStateKey,
  signal,
} from '@angular/core';
import { CommonModule, DatePipe, isPlatformBrowser } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { interval, of } from 'rxjs';
import { catchError, filter, finalize, switchMap, tap } from 'rxjs/operators';
import {
  RagAnswerStatus,
  RagIndexStartResponse,
  RagQueryResponse,
  RagStatsResponse,
} from '../../entity/Rag';
import { RagJobStage, RagProgressEvent } from '../../entity/RealtimeEvents';
import { RagService } from '../../services/rag.service';
import { WebRtcService } from '../../services/webrtc.service';
import { UserContextService } from '../../user-context/user-context.service';
import { getErrorMessage } from '../../utils/error.util';

const MAX_JSON_FILE_BYTES = 50 * 1024 * 1024;
const MAX_QUESTION_LENGTH = 1000;
const FALLBACK_POLL_INTERVAL_MS = 3_000;
const MAX_BUFFERED_JOB_EVENTS = 20;
const HTTP_CONFLICT = 409;
const RAG_STATS_STATE_KEY = makeStateKey<RagStatsResponse>('RAG_STATS_INITIAL');

const STAGE_PROGRESS_RANK: Record<RagJobStage, number> = {
  QUEUED: 0,
  PARSING: 1,
  CLEANING: 2,
  CHUNKING: 3,
  EMBEDDING: 4,
  UPSERTING: 5,
  COMPLETED: 6,
  FAILED: 6,
};

const STAGE_LABELS: Record<RagJobStage, string> = {
  QUEUED: 'В очереди',
  PARSING: 'Чтение и парсинг JSON',
  CLEANING: 'Очистка сообщений',
  CHUNKING: 'Разбиение на чанки',
  EMBEDDING: 'Генерация эмбеддингов',
  UPSERTING: 'Загрузка в Qdrant',
  COMPLETED: 'Завершено',
  FAILED: 'Ошибка',
};

const EXAMPLE_QUESTIONS: ReadonlyArray<string> = [
  'Кто продаёт велосипед?',
  'Какие есть объявления о сдаче квартиры?',
  'Продаётся ли детская коляска в отличном состоянии и какая цена?',
  'Какие ноутбуки или мониторы продаются и по какой цене?',
];

@Component({
  selector: 'app-rag-page',
  standalone: true,
  imports: [CommonModule, DatePipe],
  templateUrl: './index.page.html',
  styleUrls: ['./index.page.css'],
})
export default class RagPage implements OnInit {
  private readonly ragService: RagService = inject(RagService);
  private readonly webRtcService: WebRtcService = inject(WebRtcService);
  private readonly userContext: UserContextService = inject(UserContextService);
  private readonly destroyRef: DestroyRef = inject(DestroyRef);
  private readonly platformId: Object = inject(PLATFORM_ID);
  private readonly transferState: TransferState = inject(TransferState);

  readonly isBrowser: boolean = isPlatformBrowser(this.platformId);
  readonly isAuthenticated: Signal<boolean> = this.userContext.isAuthenticated;
  readonly isAdmin: Signal<boolean> = this.userContext.isAdmin;
  readonly webrtcStatus = this.webRtcService.status;

  readonly exampleQuestions: ReadonlyArray<string> = EXAMPLE_QUESTIONS;
  readonly maxQuestionLength: number = MAX_QUESTION_LENGTH;

  // Состояние индекса и загрузки файла
  readonly stats: WritableSignal<RagStatsResponse | null> = signal<RagStatsResponse | null>(null);
  readonly isStatsLoading: WritableSignal<boolean> = signal<boolean>(false);
  readonly statsError: WritableSignal<string | null> = signal<string | null>(null);

  readonly selectedFile: WritableSignal<File | null> = signal<File | null>(null);
  readonly isDragOver: WritableSignal<boolean> = signal<boolean>(false);
  readonly recreateIndex: WritableSignal<boolean> = signal<boolean>(true);
  readonly isUploading: WritableSignal<boolean> = signal<boolean>(false);
  readonly uploadError: WritableSignal<string | null> = signal<string | null>(null);

  readonly currentJob: WritableSignal<RagProgressEvent | null> = signal<RagProgressEvent | null>(null);
  private readonly bufferedEventsByJobId: Map<string, RagProgressEvent> = new Map<
    string,
    RagProgressEvent
  >();

  // Состояние вопросов к RAG
  readonly questionText: WritableSignal<string> = signal<string>('');
  readonly isQuerying: WritableSignal<boolean> = signal<boolean>(false);
  readonly queryError: WritableSignal<string | null> = signal<string | null>(null);
  readonly queryResult: WritableSignal<RagQueryResponse | null> = signal<RagQueryResponse | null>(null);

  readonly isJobActive: Signal<boolean> = computed(() => {
    const status = this.currentJob()?.status;
    return status === 'QUEUED' || status === 'PROCESSING';
  });

  readonly canStartIndexing: Signal<boolean> = computed(
    () =>
      this.isAdmin() &&
      this.selectedFile() !== null &&
      !this.isUploading() &&
      !this.isJobActive()
  );

  readonly hasIndexedData: Signal<boolean> = computed(
    () => Boolean(this.stats()?.exists) && (this.stats()?.pointsCount ?? 0) > 0
  );

  readonly canSubmitQuery: Signal<boolean> = computed(
    () =>
      this.hasIndexedData() &&
      this.questionText().trim().length > 0 &&
      this.questionText().trim().length <= MAX_QUESTION_LENGTH &&
      !this.isQuerying()
  );

  readonly currentStageLabel: Signal<string> = computed(() => {
    const stage = this.currentJob()?.stage;
    return stage ? STAGE_LABELS[stage] : '—';
  });

  readonly isIndeterminateProgress: Signal<boolean> = computed(() => {
    const job = this.currentJob();
    if (!job) {
      return false;
    }
    return (
      (job.status === 'QUEUED' || job.status === 'PROCESSING') &&
      job.stage !== 'EMBEDDING' &&
      job.totalChunks === 0
    );
  });

  readonly jobProgressPercent: Signal<number> = computed(() => {
    const job = this.currentJob();
    if (!job) {
      return 0;
    }
    if (job.status === 'COMPLETED') {
      return 100;
    }
    if (job.stage === 'UPSERTING') {
      return 95;
    }
    if (job.totalChunks > 0) {
      return Math.min(100, Math.round((job.processedChunks / job.totalChunks) * 100));
    }
    switch (job.stage) {
      case 'PARSING':
        return 10;
      case 'CLEANING':
        return 20;
      case 'CHUNKING':
        return 30;
      default:
        return 5;
    }
  });

  readonly lastIndexedAt: Signal<string | null> = computed(
    () => this.stats()?.lastIndex?.lastIndexedAt ?? this.stats()?.lastIndexedAt ?? null
  );

  readonly lastPeriodStart: Signal<string | null> = computed(
    () => this.stats()?.lastIndex?.periodStart ?? this.stats()?.periodStart ?? null
  );

  readonly lastPeriodEnd: Signal<string | null> = computed(
    () => this.stats()?.lastIndex?.periodEnd ?? this.stats()?.periodEnd ?? null
  );

  readonly lastCleanedCount: Signal<number> = computed(
    () => this.stats()?.lastIndex?.cleanedCount ?? this.stats()?.cleanedCount ?? 0
  );

  readonly lastRawCount: Signal<number> = computed(
    () => this.stats()?.lastIndex?.totalRawMessages ?? this.stats()?.totalRawMessages ?? 0
  );

  ngOnInit(): void {
    this.loadInitialStats();

    if (!this.isBrowser) {
      return;
    }

    // Подписка на WebRTC-события прогресса индексации
    this.webRtcService.ragProgress$
      .pipe(
        tap((event: RagProgressEvent) => {
          this.rememberBufferedEvent(event);
        }),
        filter((event: RagProgressEvent) => {
          const activeId = this.currentJob()?.jobId;
          if (activeId) {
            return event.jobId === activeId;
          }
          return !this.isUploading();
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe((event: RagProgressEvent) => {
        this.applyJobProgress(event);
      });

    // Страховочный опрос статуса задачи только если WebRTC отключён
    interval(FALLBACK_POLL_INTERVAL_MS)
      .pipe(
        filter(
          () =>
            this.isAdmin() &&
            this.isJobActive() &&
            this.webRtcService.status() !== 'connected'
        ),
        switchMap(() => {
          const jobId = this.currentJob()?.jobId;
          if (!jobId) {
            return of(null);
          }
          return this.ragService.getJobStatus(jobId).pipe(catchError(() => of(null)));
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe((job: RagProgressEvent | null) => {
        if (job) {
          this.applyJobProgress(job);
        }
      });
  }

  refreshStats(): void {
    this.isStatsLoading.set(true);
    this.statsError.set(null);

    this.ragService
      .getStats()
      .pipe(
        finalize(() => this.isStatsLoading.set(false)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (data: RagStatsResponse) => {
          this.applyStats(data);
        },
        error: (err: unknown) => {
          this.statsError.set(getErrorMessage(err, 'Не удалось загрузить статистику базы знаний.'));
        },
      });
  }

  onFileSelected(event: Event): void {
    if (!this.isBrowser) {
      return;
    }
    const input = event.target as HTMLInputElement;
    const file = input.files && input.files.length > 0 ? input.files[0] : null;
    this.applySelectedFile(file);
    input.value = '';
  }

  onDragOver(event: DragEvent): void {
    event.preventDefault();
    event.stopPropagation();
    if (!this.isUploading() && !this.isJobActive()) {
      this.isDragOver.set(true);
    }
  }

  onDragLeave(event: DragEvent): void {
    event.preventDefault();
    event.stopPropagation();
    this.isDragOver.set(false);
  }

  onDrop(event: DragEvent): void {
    event.preventDefault();
    event.stopPropagation();
    this.isDragOver.set(false);

    if (!this.isBrowser || this.isUploading() || this.isJobActive()) {
      return;
    }

    const file =
      event.dataTransfer?.files && event.dataTransfer.files.length > 0
        ? event.dataTransfer.files[0]
        : null;
    this.applySelectedFile(file);
  }

  onToggleRecreate(event: Event): void {
    const checkbox = event.target as HTMLInputElement;
    this.recreateIndex.set(checkbox.checked);
  }

  onStartIndexing(): void {
    const file = this.selectedFile();
    if (!this.isBrowser || !file || !this.canStartIndexing()) {
      return;
    }

    this.uploadError.set(null);
    this.currentJob.set(null);
    this.isUploading.set(true);

    this.ragService
      .startIndexing(file, this.recreateIndex())
      .pipe(
        finalize(() => this.isUploading.set(false)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (response: RagIndexStartResponse) => {
          const buffered = this.bufferedEventsByJobId.get(response.jobId);
          if (buffered) {
            this.applyJobProgress(buffered);
            return;
          }

          this.currentJob.set({
            type: 'RAG_PROGRESS',
            userId: null,
            jobId: response.jobId,
            status: 'QUEUED',
            stage: 'QUEUED',
            processedChunks: 0,
            totalChunks: 0,
            message: 'Задача поставлена в очередь индексации...',
            stats: null,
            error: null,
          });
          this.syncJobStatus(response.jobId);
        },
        error: (err: unknown) => {
          this.uploadError.set(this.extractHttpError(err, 'Не удалось запустить индексацию.'));
          if (err instanceof HttpErrorResponse && err.status === HTTP_CONFLICT) {
            this.refreshStats();
          }
        },
      });
  }

  onQuestionInput(event: Event): void {
    const target = event.target as HTMLTextAreaElement;
    this.questionText.set(target.value);
  }

  onQuestionKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      this.onSubmitQuestion();
    }
  }

  onSelectExample(example: string): void {
    this.questionText.set(example);
    this.queryError.set(null);
  }

  onSubmitQuestion(): void {
    if (!this.canSubmitQuery()) {
      return;
    }

    const question = this.questionText().trim();
    this.isQuerying.set(true);
    this.queryError.set(null);

    this.ragService
      .askQuestion(question)
      .pipe(
        finalize(() => this.isQuerying.set(false)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (response: RagQueryResponse) => {
          this.queryResult.set(response);
        },
        error: (err: unknown) => {
          this.queryError.set(this.extractHttpError(err, 'Не удалось получить ответ от RAG-сервиса.'));
        },
      });
  }

  getAnswerStatusLabel(status: RagAnswerStatus): string {
    switch (status) {
      case 'ANSWERED':
        return 'Полный ответ';
      case 'PARTIAL':
        return 'Частичное подтверждение';
      case 'NOT_FOUND':
      default:
        return 'Нет подтверждения в переписке';
    }
  }

  formatFileSize(bytes: number): string {
    if (bytes < 1024) {
      return `${bytes} Б`;
    }
    if (bytes < 1024 * 1024) {
      return `${(bytes / 1024).toFixed(1)} КБ`;
    }
    return `${(bytes / (1024 * 1024)).toFixed(2)} МБ`;
  }

  formatScorePercent(score: number | undefined): string | null {
    if (typeof score !== 'number' || !Number.isFinite(score)) {
      return null;
    }
    return `${Math.round(score * 100)}%`;
  }

  private loadInitialStats(): void {
    if (this.isBrowser && this.transferState.hasKey(RAG_STATS_STATE_KEY)) {
      const cached = this.transferState.get(RAG_STATS_STATE_KEY, null);
      this.transferState.remove(RAG_STATS_STATE_KEY);
      if (cached) {
        this.applyStats(cached);
        return;
      }
    }

    this.isStatsLoading.set(true);
    this.ragService
      .getStats()
      .pipe(
        finalize(() => this.isStatsLoading.set(false)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (data: RagStatsResponse) => {
          if (!this.isBrowser) {
            this.transferState.set(RAG_STATS_STATE_KEY, data);
          }
          this.applyStats(data);
        },
        error: (err: unknown) => {
          if (this.isBrowser) {
            this.statsError.set(getErrorMessage(err, 'Не удалось загрузить статус индексации.'));
          }
        },
      });
  }

  private applyStats(data: RagStatsResponse): void {
    this.stats.set(data);
    if (data.activeJob && !this.currentJob()) {
      this.currentJob.set(data.activeJob);
    }
  }

  private applyJobProgress(event: RagProgressEvent): void {
    const current = this.currentJob();
    if (current && current.jobId === event.jobId && !this.isNewerOrEqualEvent(event, current)) {
      return;
    }

    const prevStatus = current?.jobId === event.jobId ? current.status : undefined;
    this.currentJob.set(event);

    if (event.status === 'COMPLETED' && prevStatus !== 'COMPLETED') {
      this.refreshStats();
    }
  }

  private syncJobStatus(jobId: string): void {
    this.ragService
      .getJobStatus(jobId)
      .pipe(
        catchError(() => of(null)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe((job: RagProgressEvent | null) => {
        if (!job) {
          return;
        }
        this.rememberBufferedEvent(job);
        const current = this.currentJob();
        if (!current || current.jobId === job.jobId) {
          this.applyJobProgress(job);
        }
      });
  }

  private rememberBufferedEvent(event: RagProgressEvent): void {
    if (!event?.jobId) {
      return;
    }
    const existing = this.bufferedEventsByJobId.get(event.jobId) ?? null;
    if (!this.isNewerOrEqualEvent(event, existing)) {
      return;
    }
    if (this.bufferedEventsByJobId.has(event.jobId)) {
      this.bufferedEventsByJobId.delete(event.jobId);
    }
    this.bufferedEventsByJobId.set(event.jobId, event);

    while (this.bufferedEventsByJobId.size > MAX_BUFFERED_JOB_EVENTS) {
      const oldestKey = this.bufferedEventsByJobId.keys().next().value;
      if (oldestKey !== undefined) {
        this.bufferedEventsByJobId.delete(oldestKey);
      } else {
        break;
      }
    }
  }

  private isNewerOrEqualEvent(
    candidate: RagProgressEvent,
    current: RagProgressEvent | null
  ): boolean {
    if (!current || current.jobId !== candidate.jobId) {
      return true;
    }
    if (current.status === 'COMPLETED' || current.status === 'FAILED') {
      return candidate.status === current.status;
    }
    if (candidate.status === 'COMPLETED' || candidate.status === 'FAILED') {
      return true;
    }

    const candidateRank = STAGE_PROGRESS_RANK[candidate.stage] ?? 0;
    const currentRank = STAGE_PROGRESS_RANK[current.stage] ?? 0;
    if (candidateRank !== currentRank) {
      return candidateRank > currentRank;
    }
    return candidate.processedChunks >= current.processedChunks;
  }

  private applySelectedFile(file: File | null): void {
    if (!file) {
      return;
    }

    const isJsonName = file.name.toLowerCase().endsWith('.json');
    if (!isJsonName) {
      this.uploadError.set('Допускаются только JSON-файлы выгрузки Telegram (.json).');
      return;
    }

    const isForeignMime =
      file.type !== '' &&
      file.type !== 'application/json' &&
      file.type !== 'text/json' &&
      file.type !== 'text/plain';

    if (isForeignMime) {
      this.uploadError.set('Выбранный файл имеет неподдерживаемый MIME-тип. Выберите JSON-файл (.json).');
      return;
    }

    if (file.size === 0) {
      this.uploadError.set('Выбранный JSON-файл пуст.');
      return;
    }

    if (file.size > MAX_JSON_FILE_BYTES) {
      this.uploadError.set('Размер файла превышает максимально допустимые 50 МБ.');
      return;
    }

    this.uploadError.set(null);
    this.selectedFile.set(file);
  }

  private extractHttpError(err: unknown, fallback: string): string {
    if (err instanceof HttpErrorResponse && err.status === 0) {
      return 'Не удалось связаться с сервером.';
    }
    return getErrorMessage(err, fallback);
  }
}
