import React from 'react';

export interface SplitterHandleProps {
  value: number;
  min: number;
  max: number;
  step?: number;
  isDragging?: boolean;
  className?: string;
  role?: string;
  tabIndex?: number;
  ariaLabel: string;
  ariaValueMin?: number;
  ariaValueMax?: number;
  ariaValueNow?: number;
  ariaValueText?: string;
  title?: string;
  testId?: string;
  onBegin: () => void;
  onMove?: (event: React.PointerEvent<HTMLDivElement>, parentRect: DOMRect) => void;
  onChange?: (value: number) => void;
  onCommit: () => void;
  onCancel: () => void;
  onReset?: () => void;
  onAdjust: (delta: number) => void;
  onExtremum?: (ext: 'min' | 'max') => void;
}

export default function SplitterHandle({
  value,
  min,
  max,
  step = 1,
  isDragging = false,
  className,
  role = 'separator',
  tabIndex = 0,
  ariaLabel,
  ariaValueMin,
  ariaValueMax,
  ariaValueNow,
  ariaValueText,
  title,
  testId = 'chatcore-splitter',
  onBegin,
  onMove,
  onChange,
  onCommit,
  onCancel,
  onReset,
  onAdjust,
  onExtremum,
}: SplitterHandleProps) {
  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    event.preventDefault();
    onBegin();
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
    const parent = event.currentTarget.parentElement;
    if (!parent) return;
    const rect = parent.getBoundingClientRect();
    if (onMove) {
      onMove(event, rect);
    } else if (onChange) {
      const nextWidth = event.clientX - rect.left;
      onChange(nextWidth);
    }
  };

  const onPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
      onCommit();
    }
  };

  const onPointerCancel = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    onCancel();
  };

  const onDoubleClick = (event: React.MouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (onReset) onReset();
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      onAdjust(-step);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      onAdjust(step);
    } else if (event.key === 'Home') {
      event.preventDefault();
      if (onExtremum) onExtremum('min');
      else if (onChange) onChange(min);
    } else if (event.key === 'End') {
      event.preventDefault();
      if (onExtremum) onExtremum('max');
      else if (onChange) onChange(max);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      onCommit();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      onCancel();
    }
  };

  return (
    <div
      className={className || `chatcore-splitter${isDragging ? ' dragging' : ''}`}
      role={role}
      aria-orientation="vertical"
      aria-label={ariaLabel}
      aria-valuemin={ariaValueMin ?? min}
      aria-valuemax={ariaValueMax ?? max}
      aria-valuenow={ariaValueNow ?? value}
      aria-valuetext={ariaValueText}
      tabIndex={tabIndex}
      title={title}
      data-testid={testId}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onDoubleClick={onDoubleClick}
      onKeyDown={onKeyDown}
    />
  );
}
