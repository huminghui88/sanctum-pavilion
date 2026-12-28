import { useState } from "react";
import {
  closestCenter,
  DndContext,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  rectSortingStrategy,
  SortableContext,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { GripVertical, Plus, X } from "lucide-react";
import { cn } from "cn";

import { moveReasoningLevel } from "@/lib/model-reasoning";

/**
 * 推理等级编辑器（对标 ZCode `ProviderModelReasoningLevelEditor`）：
 * - 点击档位进入内联改名（失焦提交，未修改则取消）；
 * - `+` 在末尾新增；
 * - 拖拽手柄用 @dnd-kit PointerSensor 排序（Tauri 原生拖放会屏蔽 HTML5 DnD，
 *   因此不能用 `draggable`），同时支持 `Alt+←/→` 键盘移动；
 * - 只剩一个档位时禁用删除。
 */
export function ReasoningLevelEditor({
  values,
  onChange,
  onReject,
}: {
  values: string[];
  onChange: (values: string[]) => void;
  /** 档位为空 / 重复时的提示（由弹窗层 toast） */
  onReject?: (message: string) => void;
}) {
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [draft, setDraft] = useState("");
  const [announcement, setAnnouncement] = useState("");

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
  );

  const beginEdit = (index: number, value = "") => {
    setEditingIndex(index);
    setDraft(value);
  };

  const cancelEdit = () => {
    setEditingIndex(null);
    setDraft("");
  };

  const commitEdit = () => {
    if (editingIndex === null) {
      return;
    }
    const next = draft.trim();
    const current = values[editingIndex] ?? "";
    if (!next) {
      cancelEdit();
      return;
    }
    if (
      values.some((value, index) => index !== editingIndex && value === next)
    ) {
      onReject?.(`档位「${next}」已存在，不能重复`);
      cancelEdit();
      return;
    }
    // 打开后原样失焦不算修改
    if (editingIndex < values.length && next === current) {
      cancelEdit();
      return;
    }
    const nextValues = [...values];
    if (editingIndex === values.length) {
      nextValues.push(next);
    } else {
      nextValues[editingIndex] = next;
    }
    onChange(nextValues);
    cancelEdit();
  };

  const move = (from: number, to: number) => {
    const next = moveReasoningLevel(values, from, to);
    if (next.join("\u0000") === values.join("\u0000")) {
      return;
    }
    onChange(next);
    const moved = values[from];
    if (moved) {
      setAnnouncement(`档位「${moved}」已移动到第 ${to + 1} 位`);
    }
  };

  const handleDragEnd = (event: DragEndEvent) => {
    const from = values.indexOf(String(event.active.id));
    const to = event.over ? values.indexOf(String(event.over.id)) : -1;
    if (from >= 0 && to >= 0) {
      move(from, to);
    }
  };

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          onDragEnd={handleDragEnd}
        >
          <SortableContext items={values} strategy={rectSortingStrategy}>
            {values.map((value, index) => (
              <SortableLevelChip
                key={value}
                value={value}
                index={index}
                editing={editingIndex === index}
                dragDisabled={editingIndex !== null}
                editingValue={draft}
                canDelete={values.length > 1 && editingIndex === null}
                onEditingValueChange={setDraft}
                onBeginEdit={() => beginEdit(index, value)}
                onCommit={commitEdit}
                onCancel={cancelEdit}
                onDelete={() =>
                  onChange(values.filter((_, itemIndex) => itemIndex !== index))
                }
                onMove={(to) => move(index, to)}
              />
            ))}
          </SortableContext>
        </DndContext>

        {editingIndex === values.length ? (
          <input
            autoFocus
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={commitEdit}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                commitEdit();
              }
              if (event.key === "Escape") {
                event.preventDefault();
                cancelEdit();
              }
            }}
            placeholder="参数值"
            aria-label="新增推理等级"
            className="h-8 w-24 rounded-lg border border-input bg-field px-2 text-body-sm text-foreground outline-none placeholder:text-subtle-foreground"
          />
        ) : (
          <button
            type="button"
            onClick={() => beginEdit(values.length, "")}
            disabled={editingIndex !== null}
            aria-label="添加推理等级"
            className="flex h-8 cursor-pointer items-center gap-1 rounded-lg border border-dashed border-border px-2 text-body-sm text-muted-foreground transition-colors outline-none hover:border-input hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-40"
          >
            <Plus className="size-3.5" aria-hidden="true" />
            {values.length === 0 ? "添加推理等级" : null}
          </button>
        )}
        <span className="sr-only" role="status" aria-live="polite">
          {announcement}
        </span>
      </div>
      <p className="text-caption leading-relaxed text-subtle-foreground">
        拖拽手柄排序 · 点击档位改名 · Alt+←/→ 移动
      </p>
    </div>
  );
}

function SortableLevelChip({
  value,
  index,
  editing,
  dragDisabled,
  editingValue,
  canDelete,
  onEditingValueChange,
  onBeginEdit,
  onCommit,
  onCancel,
  onDelete,
  onMove,
}: {
  value: string;
  index: number;
  editing: boolean;
  dragDisabled: boolean;
  editingValue: string;
  canDelete: boolean;
  onEditingValueChange: (value: string) => void;
  onBeginEdit: () => void;
  onCommit: () => void;
  onCancel: () => void;
  onDelete: () => void;
  onMove: (to: number) => void;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: value, disabled: editing || dragDisabled });

  return (
    <div
      ref={setNodeRef}
      style={{
        transform: CSS.Transform.toString(transform),
        transition,
      }}
      className={cn(
        "group box-border inline-flex h-8 select-none items-center rounded-lg border bg-muted text-body-sm text-foreground",
        editing ? "border-input" : "border-border",
        isDragging && "relative z-10 opacity-60 shadow-md",
      )}
      onKeyDown={(event) => {
        if (editing || dragDisabled) {
          return;
        }
        if (event.altKey && event.key === "ArrowLeft") {
          event.preventDefault();
          onMove(index - 1);
        }
        if (event.altKey && event.key === "ArrowRight") {
          event.preventDefault();
          onMove(index + 1);
        }
      }}
    >
      <button
        type="button"
        {...attributes}
        {...listeners}
        aria-label={`拖拽排序：${value}`}
        title="拖拽调整顺序"
        className="ml-0.5 flex h-7 w-5 shrink-0 cursor-grab touch-none items-center justify-center rounded text-subtle-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing"
      >
        <GripVertical className="size-3" aria-hidden="true" />
      </button>

      {editing ? (
        <input
          autoFocus
          value={editingValue}
          onChange={(event) => onEditingValueChange(event.target.value)}
          onBlur={onCommit}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              onCommit();
            }
            if (event.key === "Escape") {
              event.preventDefault();
              onCancel();
            }
          }}
          aria-label={`修改档位 ${value} 的参数值`}
          className="h-6 w-20 rounded-sm border border-input bg-field px-1 text-body-sm text-foreground outline-none"
        />
      ) : (
        <button
          type="button"
          onClick={onBeginEdit}
          className="min-w-6 cursor-text rounded px-1 text-body-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
          title="点击修改参数值"
        >
          {value}
        </button>
      )}

      <button
        type="button"
        disabled={!canDelete}
        onClick={onDelete}
        aria-label={`移除推理等级 ${value}`}
        className={cn(
          "mr-0.5 flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-subtle-foreground opacity-0 transition-opacity outline-none hover:text-status-danger focus-visible:opacity-100 group-hover:opacity-100",
          !canDelete && "hidden",
        )}
      >
        <X className="size-3" aria-hidden="true" />
      </button>
    </div>
  );
}
