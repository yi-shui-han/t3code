import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import type { ContextMenuSource } from "@t3tools/contracts/ipc";
import { ChevronDownIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";

const MACHINE_DRAG_TYPE = "application/x-t3-machine-folder";

/** The machine's sidebar tree row, and the key its open state is saved under. */
export function sidebarMachineRowId(environmentId: EnvironmentId) {
  return `machine:${environmentId}`;
}

/** A computer in the boring sidebar, above the folders of the projects on it. */
export function SidebarMachineFolderHeader(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly machine: EnvironmentMachineKind;
  readonly collapsed: boolean;
  readonly hiddenThreadCount: number;
  readonly dragged: EnvironmentId | null;
  readonly onDrag: (environmentId: EnvironmentId | null) => void;
  /** Puts the dragged machine in this one's place. */
  readonly onDrop: (environmentId: EnvironmentId) => void;
  readonly onToggle: (environmentId: EnvironmentId) => void;
  readonly onContextMenu: (
    environmentId: EnvironmentId,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
}) {
  const { environmentId, label, collapsed } = props;
  const [dragOver, setDragOver] = useState(false);
  const canDrop = props.dragged !== null && props.dragged !== environmentId;
  if (dragOver && !canDrop) setDragOver(false);
  return (
    <li data-testid="sidebar-machine-folder" className="mt-4 list-none first:mt-0">
      <button
        type="button"
        data-sidebar-row={sidebarMachineRowId(environmentId)}
        aria-expanded={!collapsed}
        draggable
        onDragStart={(event) => {
          event.dataTransfer.setData(MACHINE_DRAG_TYPE, "");
          event.dataTransfer.effectAllowed = "move";
          props.onDrag(environmentId);
        }}
        onDragEnd={() => props.onDrag(null)}
        onDragOver={(event) => {
          if (!canDrop || !event.dataTransfer.types.includes(MACHINE_DRAG_TYPE)) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(event) => {
          if (!canDrop || !event.dataTransfer.types.includes(MACHINE_DRAG_TYPE)) return;
          event.preventDefault();
          setDragOver(false);
          props.onDrop(environmentId);
        }}
        data-thread-move-over={dragOver ? "" : undefined}
        onClick={() => props.onToggle(environmentId)}
        onContextMenu={(event) => {
          event.preventDefault();
          props.onContextMenu(
            environmentId,
            { x: event.clientX, y: event.clientY },
            contextMenuSourceOf(event),
          );
        }}
        className="flex h-8 w-full cursor-grab items-center gap-2.5 rounded-(--control-radius) border-b border-sidebar-border px-(--sidebar-row-content-inset) text-left outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-thread-move-over:bg-sidebar-row-hover data-thread-move-over:ring-1 data-thread-move-over:ring-inset data-thread-move-over:ring-primary/70"
      >
        <EnvironmentMachineIcon
          kind={props.machine}
          aria-hidden
          className="pointer-events-none size-4 shrink-0 text-sidebar-muted-foreground"
        />
        <span
          className="min-w-0 flex-1 truncate text-sm font-semibold text-sidebar-foreground"
          dir={textDirection(label)}
        >
          {label}
        </span>
        {props.hiddenThreadCount > 0 ? (
          <span className="text-xs tabular-nums text-sidebar-muted-foreground">
            {props.hiddenThreadCount}
          </span>
        ) : null}
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-3 shrink-0 text-sidebar-muted-foreground transition-transform",
            collapsed && "-rotate-90",
          )}
        />
      </button>
    </li>
  );
}
