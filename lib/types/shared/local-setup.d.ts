export interface SearchPreferences {
    ocrModel: string;
    descriptionModel: string;
    device: 'auto' | 'single' | 'cpu' | 'npu' | 'igpu' | 'gpu';
    threads: number;
    unloadSeconds: number;
    quietSeconds: number;
    schedule: 'always' | 'background' | 'window' | 'paused';
    windowStart: string;
    windowEnd: string;
}
export interface LocalSetup {
    automatic?: {
        status: 'running' | 'ready' | 'error' | 'paused';
        step: 'search' | 'ocr';
        stage?: string;
        backend?: string;
        error?: string;
    };
    parallelSupported?: boolean;
    parallel?: ParallelIndexStatus;
    setup: {
        status: 'new' | 'running' | 'ready' | 'error';
        step: number;
        device: string;
        error?: string;
        progress?: {
            received: number;
            total: number;
        };
    };
    steps: string[];
    settings: SearchPreferences;
}
export interface ParallelIndexStatus {
    status: 'waiting' | 'preparing' | 'ready' | 'error';
    message?: string;
}
export interface VisionCatalog {
    models: Array<{
        id: string;
        name: string;
        verified: boolean;
        acceptsImages?: boolean;
    }>;
    unavailable: string[];
}
export interface DocumentSetup {
    parallel?: ParallelIndexStatus;
    status: 'new' | 'running' | 'ready' | 'error';
    supported: boolean;
    stage?: string;
    progress?: {
        received: number;
        total: number;
    };
    error?: string;
    backend?: 'ovis' | 'ovis-bf16' | 'ovis3-bf16';
}
//# sourceMappingURL=local-setup.d.ts.map