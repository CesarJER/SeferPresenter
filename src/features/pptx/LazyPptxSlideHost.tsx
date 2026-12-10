import React, { Suspense, lazy } from 'react';
import { Loader2 } from 'lucide-react';
import type { PptxSlideHostProps } from './PptxSlideHost';

const LazyPptxSlideHostInner = lazy(() => import('./PptxSlideHost'));

export const LazyPptxSlideHost: React.FC<PptxSlideHostProps> = (props) => {
  return (
    <Suspense
      fallback={
        <div
          role="status"
          data-pptx-host="loading-bundle"
          className={`flex flex-col items-center justify-center gap-2 w-full h-full bg-gray-950/90 text-gray-300 ${
            props.isPreview ? 'p-3 text-xs' : 'p-6 text-sm'
          } ${props.className || ''}`}
        >
          <Loader2 className={`${props.isPreview ? 'w-5 h-5' : 'w-8 h-8'} animate-spin text-yellow-400`} />
          <span className="font-semibold">Cargando módulo visual PPTX…</span>
        </div>
      }
    >
      <LazyPptxSlideHostInner {...props} />
    </Suspense>
  );
};
