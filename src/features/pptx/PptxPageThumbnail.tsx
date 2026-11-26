import React, { useEffect, useRef, useState } from 'react';
import type { PptxPackageManifest } from '../../types/pptx';
import { buildPptxThumbnailSrcDoc, loadPptxThumbnails } from './pptxThumbnailCache';

interface Props {
  packageId: string;
  entryPath: string;
  pageIndex: number;
  viewport: PptxPackageManifest['viewport'];
  widthPx?: number;
  className?: string;
}

export const PptxPageThumbnail: React.FC<Props> = ({
  packageId,
  entryPath,
  pageIndex,
  viewport,
  widthPx = 224,
  className = '',
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const [measuredWidth, setMeasuredWidth] = useState<number>(widthPx);
  const [srcDoc, setSrcDoc] = useState<string | null>(null);

  useEffect(() => {
    const node = containerRef.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    const update = () => {
      if (node.clientWidth > 0) setMeasuredWidth(node.clientWidth);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let active = true;
    loadPptxThumbnails(packageId, entryPath).then((parsed) => {
      if (!active || !parsed) return;
      setSrcDoc(buildPptxThumbnailSrcDoc(parsed, pageIndex, viewport, measuredWidth));
    });
    return () => {
      active = false;
    };
  }, [packageId, entryPath, pageIndex, viewport, measuredWidth]);

  return (
    <div
      ref={containerRef}
      className={`relative aspect-video w-full overflow-hidden bg-gray-950 select-none ${className}`}
    >
      {srcDoc ? (
        <iframe
          title={`Miniatura diapositiva ${pageIndex + 1}`}
          srcDoc={srcDoc}
          sandbox="allow-same-origin"
          tabIndex={-1}
          aria-hidden="true"
          className="pointer-events-none h-full w-full border-0"
        />
      ) : (
        <div className="flex h-full w-full items-center justify-center text-[11px] font-bold text-gray-500">
          {pageIndex + 1}
        </div>
      )}
    </div>
  );
};
