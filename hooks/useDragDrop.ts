"use client";

import { useState, useCallback, useRef } from "react";

export function getTransferredFiles(transfer: DataTransfer): File[] {
  const items = Array.from(transfer.items).filter((item) => item.kind === "file");
  if (items.length === 0) return Array.from(transfer.files);
  return items.flatMap((item) => {
    if (item.webkitGetAsEntry?.()?.isDirectory) return [];
    const file = item.getAsFile();
    return file ? [file] : [];
  });
}

function hasTransferredFiles(transfer: DataTransfer): boolean {
  return transfer.types.includes("Files") || Array.from(transfer.items).some((item) => item.kind === "file");
}

export function useDragDrop(onDrop: (files: File[]) => void, enabled: boolean) {
  const [isDragOver, setIsDragOver] = useState(false);
  const counterRef = useRef(0);

  const handleDragEnter = useCallback((e: React.DragEvent) => {
    if (!hasTransferredFiles(e.dataTransfer)) return;
    e.preventDefault();
    if (!enabled) return;
    counterRef.current += 1;
    setIsDragOver(true);
  }, [enabled]);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    if (!hasTransferredFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = enabled ? "copy" : "none";
  }, [enabled]);

  const handleDragLeave = useCallback(() => {
    counterRef.current -= 1;
    if (counterRef.current <= 0) {
      counterRef.current = 0;
      setIsDragOver(false);
    }
  }, []);

  const handleDrop = useCallback((e: React.DragEvent) => {
    if (!hasTransferredFiles(e.dataTransfer)) return;
    e.preventDefault();
    counterRef.current = 0;
    setIsDragOver(false);
    if (enabled) onDrop(getTransferredFiles(e.dataTransfer));
  }, [enabled, onDrop]);

  return { isDragOver, handleDragEnter, handleDragOver, handleDragLeave, handleDrop };
}
