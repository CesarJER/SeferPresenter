import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Presentation } from '../../types/presentation';
import type { PptxPackageManifest, PptxStop } from '../../types/pptx';

const PPTX_SHA256_RE = /^[a-f0-9]{64}$/;

export interface PptxPackageSummary {
  packageId: string;
  sourceName?: string | null;
  sourceSha256: string;
  entryPath: string;
  viewport: PptxPackageManifest['viewport'];
  pageCount: number;
  stopCount: number;
  firstStop: PptxStop | null;
  lastStop: PptxStop | null;
  capabilities: PptxPackageManifest['capabilities'];
  diagnostics: PptxPackageManifest['diagnostics'];
  preparation: PptxPackageManifest['preparation'];
}

export interface PptxPackageErrorEntry {
  packageId: string;
  code: string;
  message: string;
}

export interface PptxSourceFileSummary {
  fileName: string;
  sizeBytes: number;
  mtimeMs: number;
  preparedPackageId: string | null;
}

export interface PptxPackageCatalogResult {
  available: boolean;
  status: 'AVAILABLE' | 'UNAVAILABLE' | 'ERROR';
  reason: string | null;
  message: string | null;
  packages: PptxPackageSummary[];
  sources?: PptxSourceFileSummary[];
  errors: PptxPackageErrorEntry[];
}

export type PptxPrepareResult =
  | { ok: true; fileName: string; package: PptxPackageSummary }
  | ({ ok: false } & PptxManifestError);

export interface PptxManifestError {
  status: number;
  code: string;
  message: string;
}

export type PptxManifestLookupResult =
  | { ok: true; manifest: PptxPackageManifest }
  | ({ ok: false } & PptxManifestError);

const parseErrorBody = async (res: Response, fallbackMessage: string): Promise<PptxManifestError> => {
  try {
    const body = (await res.json()) as { code?: unknown; error?: unknown; message?: unknown };
    return {
      status: res.status,
      code: typeof body.code === 'string' && body.code ? body.code : `HTTP_${res.status}`,
      message:
        typeof body.error === 'string' && body.error
          ? body.error
          : typeof body.message === 'string' && body.message
            ? body.message
            : fallbackMessage,
    };
  } catch {
    return {
      status: res.status,
      code: `HTTP_${res.status}`,
      message: fallbackMessage,
    };
  }
};

export async function fetchPptxPackageCatalog(signal?: AbortSignal): Promise<PptxPackageCatalogResult> {
  const res = await fetch('/api/pptx/packages', {
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
    cache: 'no-store',
    signal,
  });

  if (!res.ok) {
    const parsed = await parseErrorBody(res, `HTTP ${res.status}`);
    return {
      available: false,
      status: res.status === 503 ? 'UNAVAILABLE' : 'ERROR',
      reason: parsed.code,
      message: parsed.message,
      packages: [],
      errors: [],
    };
  }

  const data = (await res.json()) as Partial<PptxPackageCatalogResult>;
  return {
    available: data.available === true,
    status: data.status === 'AVAILABLE' || data.status === 'UNAVAILABLE' ? data.status : 'ERROR',
    reason: typeof data.reason === 'string' ? data.reason : null,
    message: typeof data.message === 'string' ? data.message : null,
    packages: Array.isArray(data.packages) ? data.packages : [],
    sources: Array.isArray(data.sources) ? data.sources : [],
    errors: Array.isArray(data.errors) ? data.errors : [],
  };
}

export async function preparePptxSource(
  fileName: string,
  options?: { acceptTimingAdjustments?: boolean; signal?: AbortSignal },
): Promise<PptxPrepareResult> {
  const res = await fetch('/api/pptx/prepare', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      fileName,
      acceptTimingAdjustments: options?.acceptTimingAdjustments === true,
    }),
    signal: options?.signal,
  });
  if (!res.ok) {
    const err = await parseErrorBody(res, `No se pudo preparar el archivo PPTX (${res.status})`);
    return { ok: false, ...err };
  }
  const body = (await res.json()) as { fileName: string; package: PptxPackageSummary };
  return { ok: true, fileName: body.fileName, package: body.package };
}

export async function uploadPptxFile(file: File, signal?: AbortSignal): Promise<PptxPrepareResult> {
  const res = await fetch('/api/pptx/upload', {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-File-Name': encodeURIComponent(file.name),
      Accept: 'application/json',
    },
    body: file,
    signal,
  });
  if (!res.ok) {
    const err = await parseErrorBody(res, `No se pudo subir el archivo PPTX (${res.status})`);
    return { ok: false, ...err };
  }
  const body = (await res.json()) as { fileName: string; package: PptxPackageSummary };
  return { ok: true, fileName: body.fileName, package: body.package };
}

export async function deletePptxPackage(
  packageId: string,
  signal?: AbortSignal,
): Promise<{ ok: true; packageId: string } | ({ ok: false } & PptxManifestError)> {
  if (!PPTX_SHA256_RE.test(packageId)) {
    return {
      ok: false,
      status: 400,
      code: 'PPTX_PACKAGE_INVALID_ID',
      message: 'Identificador de paquete PPTX inválido',
    };
  }
  const res = await fetch(`/api/pptx/packages/${encodeURIComponent(packageId)}`, {
    method: 'DELETE',
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
    signal,
  });
  if (!res.ok) {
    const err = await parseErrorBody(res, `No se pudo borrar el paquete PPTX (${res.status})`);
    return { ok: false, ...err };
  }
  return { ok: true, packageId };
}

export async function fetchPublicPptxManifest(
  packageId: string,
  signal?: AbortSignal,
): Promise<PptxManifestLookupResult> {
  if (!PPTX_SHA256_RE.test(packageId)) {
    return {
      ok: false,
      status: 400,
      code: 'PPTX_PACKAGE_INVALID_ID',
      message: 'Identificador de paquete PPTX inválido',
    };
  }

  const res = await fetch(`/pptx/packages/${encodeURIComponent(packageId)}/manifest.json`, {
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
    cache: 'no-store',
    signal,
  });

  if (!res.ok) {
    const err = await parseErrorBody(res, `No se pudo verificar el paquete PPTX (${res.status})`);
    return { ok: false, ...err };
  }

  try {
    const manifest = (await res.json()) as PptxPackageManifest;
    if (!manifest || manifest.packageId !== packageId || !Array.isArray(manifest.stops) ||
        !Array.isArray(manifest.audio) || !Array.isArray(manifest.resources)) {
      return {
        ok: false,
        status: 422,
        code: 'PPTX_MANIFEST_INVALID',
        message: 'El manifiesto del paquete PPTX no coincide o es inválido',
      };
    }
    return { ok: true, manifest };
  } catch {
    return {
      ok: false,
      status: 422,
      code: 'PPTX_MANIFEST_PARSE_ERROR',
      message: 'No se pudo analizar el manifiesto del paquete PPTX',
    };
  }
}

export function collectPptxPackageIds(presentations: readonly Pick<Presentation, 'slides'>[]): string[] {
  const ids = new Set<string>();
  for (const presentation of presentations) {
    for (const slide of presentation.slides) {
      if (slide.type === 'pptx' && slide.pptx && PPTX_SHA256_RE.test(slide.pptx.packageId)) {
        ids.add(slide.pptx.packageId);
      }
    }
  }
  return Array.from(ids).sort();
}

export function usePptxManifests(presentations: readonly Pick<Presentation, 'slides'>[]) {
  const packageIds = useMemo(() => collectPptxPackageIds(presentations), [presentations]);
  const packageIdsKey = packageIds.join(',');
  const [reloadTick, setReloadTick] = useState(0);
  const [manifestsByPackageId, setManifestsByPackageId] = useState<Map<string, PptxPackageManifest>>(
    () => new Map(),
  );
  const [errorsByPackageId, setErrorsByPackageId] = useState<Map<string, PptxManifestError>>(
    () => new Map(),
  );

  const reloadManifests = useCallback(() => {
    setReloadTick((tick) => tick + 1);
  }, []);

  useEffect(() => {
    if (!packageIdsKey) {
      setManifestsByPackageId((prev) => (prev.size === 0 ? prev : new Map()));
      setErrorsByPackageId((prev) => (prev.size === 0 ? prev : new Map()));
      return;
    }

    const ids = packageIdsKey.split(',');
    const controller = new AbortController();
    let cancelled = false;

    Promise.all(
      ids.map(async (packageId) => ({
        packageId,
        result: await fetchPublicPptxManifest(packageId, controller.signal),
      })),
    )
      .then((entries) => {
        if (cancelled) return;
        const nextManifests = new Map<string, PptxPackageManifest>();
        const nextErrors = new Map<string, PptxManifestError>();
        for (const { packageId, result } of entries) {
          if (result.ok) {
            nextManifests.set(packageId, result.manifest);
          } else {
            nextErrors.set(packageId, {
              status: result.status,
              code: result.code,
              message: result.message,
            });
          }
        }
        setManifestsByPackageId(nextManifests);
        setErrorsByPackageId(nextErrors);
      })
      .catch((error: unknown) => {
        if (cancelled || controller.signal.aborted) return;
        const message = error instanceof Error ? error.message : 'Error de red cargando manifiestos PPTX';
        const nextErrors = new Map<string, PptxManifestError>();
        for (const packageId of ids) {
          nextErrors.set(packageId, { status: 500, code: 'PPTX_MANIFEST_FETCH_ERROR', message });
        }
        setManifestsByPackageId(new Map());
        setErrorsByPackageId(nextErrors);
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [packageIdsKey, reloadTick]);

  return {
    manifestsByPackageId,
    errorsByPackageId,
    reloadManifests,
  };
}
