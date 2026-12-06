import React, { useMemo, useRef, useState } from 'react';
import { FileUp, Loader2, Presentation as PresentationIcon, RefreshCw, Sparkles, Trash2 } from 'lucide-react';
import {
  deletePptxPackage,
  preparePptxSource,
  uploadPptxFile,
  type PptxPackageCatalogResult,
  type PptxPackageSummary,
} from './pptxPackagesApi';
import { translate } from '../../i18n/runtime';
import { useUiTranslation } from '../../i18n/useUiTranslation';

interface Props {
  catalog: PptxPackageCatalogResult | null;
  catalogLoading?: boolean;
  onSelectPackage: (pkg: PptxPackageSummary) => void;
  onReloadCatalog?: () => void;
  onCancelChange?: () => void;
}

export const PptxPackagePicker: React.FC<Props> = ({
  catalog,
  catalogLoading = false,
  onSelectPackage,
  onReloadCatalog,
  onCancelChange,
}) => {
  useUiTranslation('control');
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const packages = useMemo(() => {
    const bySource = new Map<string, PptxPackageSummary>();
    for (const pkg of catalog?.packages ?? []) {
      const key = pkg.sourceSha256 || pkg.sourceName || pkg.packageId;
      const existing = bySource.get(key);
      if (!existing || (!existing.capabilities?.timed && pkg.capabilities?.timed)) {
        bySource.set(key, pkg);
      }
    }
    return Array.from(bySource.values());
  }, [catalog?.packages]);
  const sources = catalog?.sources ?? [];
  const pendingSources = sources.filter((src) => !src.preparedPackageId);

  const handleDeletePackage = async (pkg: PptxPackageSummary) => {
    const displayName = pkg.sourceName || pkg.packageId.slice(0, 12);
    if (!window.confirm(translate('control:PptxPicker.confirmDelete', '¿Borrar el paquete preparado «{{name}}»?', { name: displayName }))) {
      return;
    }
    setErrorMsg(null);
    setBusyKey(`delete:${pkg.packageId}`);
    try {
      const result = await deletePptxPackage(pkg.packageId);
      if (!result.ok) {
        setErrorMsg(result.message);
        return;
      }
      onReloadCatalog?.();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Error borrando paquete PPTX');
    } finally {
      setBusyKey(null);
    }
  };

  const handleUploadChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setErrorMsg(null);
    setBusyKey('upload');
    try {
      const result = await uploadPptxFile(file);
      if (!result.ok) {
        setErrorMsg(result.message);
        return;
      }
      onReloadCatalog?.();
      onSelectPackage(result.package);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Error subiendo archivo PPTX');
    } finally {
      setBusyKey(null);
    }
  };

  const handlePrepareSource = async (fileName: string) => {
    setErrorMsg(null);
    setBusyKey(`prepare:${fileName}`);
    try {
      const result = await preparePptxSource(fileName);
      if (!result.ok) {
        setErrorMsg(result.message);
        return;
      }
      onReloadCatalog?.();
      onSelectPackage(result.package);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Error preparando archivo PPTX');
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div
      className="bg-gray-950/60 border border-gray-800 rounded-lg p-3 space-y-3 shadow-md w-full"
      onKeyDown={(e) => e.stopPropagation()}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-800 pb-2">
        <div className="flex items-center gap-2">
          <PresentationIcon size={14} className="text-amber-400" />
          <span className="text-xs font-bold uppercase tracking-wider text-amber-300">
            {translate('control:PptxPicker.title', 'Presentación (PPTX)')}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={fileInputRef}
            type="file"
            accept=".pptx"
            className="hidden"
            onChange={handleUploadChange}
          />
          <button
            type="button"
            disabled={busyKey !== null || (catalog !== null && !catalog.available)}
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-1.5 rounded bg-amber-600 hover:bg-amber-500 px-2.5 py-1 text-xs font-bold text-white disabled:opacity-40 cursor-pointer"
          >
            {busyKey === 'upload' ? (
              <Loader2 size={12} className="animate-spin" />
            ) : (
              <FileUp size={12} />
            )}
            <span>{translate('control:PptxPicker.upload', 'Subir .pptx')}</span>
          </button>
          {onReloadCatalog && (
            <button
              type="button"
              disabled={catalogLoading || busyKey !== null}
              onClick={onReloadCatalog}
              className="p-1.5 rounded border border-gray-700 bg-gray-900 text-gray-300 hover:text-white hover:bg-gray-800 disabled:opacity-40 cursor-pointer"
              title={translate('control:PptxPicker.reload', 'Actualizar lista')}
            >
              <RefreshCw size={12} className={catalogLoading ? 'animate-spin' : ''} />
            </button>
          )}
          {onCancelChange && (
            <button
              type="button"
              onClick={onCancelChange}
              className="px-2 py-1 rounded border border-gray-700 bg-gray-900 text-xs text-gray-300 hover:text-white cursor-pointer"
            >
              {translate('control:PptxPicker.cancel', 'Cancelar')}
            </button>
          )}
        </div>
      </div>

      {errorMsg && (
        <div className="rounded border border-red-800/70 bg-red-950/40 px-2.5 py-1.5 text-xs text-red-200">
          {errorMsg}
        </div>
      )}

      {catalog && !catalog.available && (
        <div className="rounded border border-amber-800/60 bg-amber-950/30 px-2.5 py-1.5 text-xs text-amber-200">
          {catalog.message || translate('control:PptxPicker.unavailable', 'Módulo PPTX no disponible')}
        </div>
      )}

      {packages.length > 0 && (
        <div className="space-y-1.5">
          <div className="text-[11px] font-semibold uppercase tracking-wide text-gray-400">
            {translate('control:PptxPicker.prepared', 'Presentaciones listas')}
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
            {packages.map((pkg, idx) => (
              <div
                key={pkg.packageId}
                className="flex items-center gap-1 rounded border border-gray-700 bg-gray-900/90 hover:border-amber-500 transition-colors"
              >
                <button
                  type="button"
                  disabled={busyKey !== null}
                  onClick={() => onSelectPackage(pkg)}
                  className="flex flex-1 min-w-0 items-center justify-between gap-2 px-2.5 py-2 text-start hover:bg-gray-800 rounded-s cursor-pointer"
                >
                  <span className="truncate text-xs font-semibold text-gray-100">
                    {pkg.sourceName ||
                      translate('control:PresentationEditor.unnamedPptxPackage', 'Paquete PPTX {{number}}', {
                        number: idx + 1,
                      })}
                  </span>
                  <span className="shrink-0 flex items-center gap-1.5 text-[11px] text-amber-300 font-medium">
                    {pkg.capabilities?.timed && (
                      <span className="rounded bg-emerald-950/70 border border-emerald-700/50 px-1.5 py-0.5 text-[10px] text-emerald-300">
                        Temporizado
                      </span>
                    )}
                    <span>{pkg.pageCount} pág.</span>
                  </span>
                </button>
                <button
                  type="button"
                  disabled={busyKey !== null}
                  onClick={() => handleDeletePackage(pkg)}
                  className="shrink-0 p-2 text-gray-400 hover:text-red-400 hover:bg-gray-800 rounded-e disabled:opacity-40 cursor-pointer"
                  title={translate('control:PptxPicker.deletePackage', 'Borrar paquete preparado')}
                >
                  {busyKey === `delete:${pkg.packageId}` ? (
                    <Loader2 size={12} className="animate-spin" />
                  ) : (
                    <Trash2 size={12} />
                  )}
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {pendingSources.length > 0 && (
        <div className="space-y-1.5">
          <div className="text-[11px] font-semibold uppercase tracking-wide text-gray-400">
            {translate('control:PptxPicker.pendingInFolder', 'Archivos en private/pptx por preparar')}
          </div>
          <div className="space-y-1">
            {pendingSources.map((src) => {
              const preparing = busyKey === `prepare:${src.fileName}`;
              return (
                <div
                  key={src.fileName}
                  className="flex items-center justify-between gap-2 rounded border border-amber-900/50 bg-amber-950/20 px-2.5 py-1.5 text-xs"
                >
                  <span className="truncate text-gray-200">{src.fileName}</span>
                  <button
                    type="button"
                    disabled={busyKey !== null}
                    onClick={() => handlePrepareSource(src.fileName)}
                    className="inline-flex shrink-0 items-center gap-1 rounded bg-amber-700 hover:bg-amber-600 px-2 py-1 text-[11px] font-bold text-white disabled:opacity-40 cursor-pointer"
                  >
                    {preparing ? <Loader2 size={11} className="animate-spin" /> : <Sparkles size={11} />}
                    <span>{translate('control:PptxPicker.prepare', 'Preparar')}</span>
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {!catalogLoading && packages.length === 0 && pendingSources.length === 0 && catalog?.available !== false && (
        <p className="text-xs text-gray-400">
          {translate(
            'control:PptxPicker.empty',
            'Sube un archivo .pptx o colócalo en la carpeta private/pptx para usarlo aquí.',
          )}
        </p>
      )}
    </div>
  );
};
