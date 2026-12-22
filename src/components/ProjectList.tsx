import { useEffect, useRef, useState } from "react";
import { ask, message } from "@tauri-apps/plugin-dialog";
import { openPath } from "@tauri-apps/plugin-opener";
import {
  DndContext,
  DragOverlay,
  MeasuringStrategy,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import type { CSSProperties } from "react";
import {
  compareProjectNames,
  useAppStore,
  type Project,
  type ProjectGroup,
} from "../store/appStore";
import { ProjectRow } from "./ProjectRow";
import { GroupHeader } from "./GroupHeader";
import { ContextMenu, type MenuItem } from "./ContextMenu";
import { Modal } from "./Modal";
import { ColorPicker } from "./ColorPicker";
import { GroupIconDialog } from "./GroupIconDialog";
import { SnippetsDialog } from "./SnippetsDialog";
import { cwdLabel } from "../utils/path";
import {
  combineStatus,
  tabStatus,
  type PanelStatus,
} from "../utils/agentStatus";

type ProjectCtxState = {
  kind: "project";
  x: number;
  y: number;
  projectId: string;
};
type GroupCtxState = {
  kind: "group";
  x: number;
  y: number;
  groupId: string;
};
type CtxState = ProjectCtxState | GroupCtxState;

type ProjectListProps = {
  onAddProject: (groupId?: string | null) => void;
  /** Substring filter applied across all projects. When non-empty, groups
   * with no matching projects are hidden and matching groups force-expand. */
  search?: string;
};

export function ProjectList({ onAddProject, search = "" }: ProjectListProps) {
  const projects = useAppStore((s) => s.projects);
  const groups = useAppStore((s) => s.groups);
  const activeProjectId = useAppStore((s) => s.activeProjectId);
  const activeTabId = useAppStore((s) => s.activeTabId);
  const tabs = useAppStore((s) => s.tabs);
  const terminals = useAppStore((s) => s.terminals);
  const sortByName = useAppStore((s) => s.settings.sortProjectsByName);
  const lastActiveTabByProject = useAppStore(
    (s) => s.lastActiveTabByProject,
  );
  const openProject = useAppStore((s) => s.openProject);
  const updateProject = useAppStore((s) => s.updateProject);
  const removeProject = useAppStore((s) => s.removeProject);
  const reorderProjects = useAppStore((s) => s.reorderProjects);
  const reorderGroups = useAppStore((s) => s.reorderGroups);
  const sortGroupProjects = useAppStore((s) => s.sortGroupProjects);
  const moveProjectToGroup = useAppStore((s) => s.moveProjectToGroup);
  const toggleGroup = useAppStore((s) => s.toggleGroup);
  const renameGroup = useAppStore((s) => s.renameGroup);
  const setGroupIcon = useAppStore((s) => s.setGroupIcon);
  const removeGroup = useAppStore((s) => s.removeGroup);
  const externalRenamingProjectId = useAppStore((s) => s.renamingProjectId);
  const requestProjectRename = useAppStore((s) => s.requestProjectRename);
  const externalRenamingGroupId = useAppStore((s) => s.renamingGroupId);
  const requestGroupRename = useAppStore((s) => s.requestGroupRename);
  const externalSnippetsProjectId = useAppStore(
    (s) => s.snippetsDialogProjectId,
  );
  const requestSnippetsDialog = useAppStore((s) => s.requestSnippetsDialog);

  const [ctx, setCtx] = useState<CtxState | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renamingGroup, setRenamingGroup] = useState<string | null>(null);
  const [colorEditId, setColorEditId] = useState<string | null>(null);
  const [iconEditGroupId, setIconEditGroupId] = useState<string | null>(null);
  const [snippetsProjectId, setSnippetsProjectId] = useState<string | null>(
    null,
  );
  const [activeDragId, setActiveDragId] = useState<string | null>(null);

  const iconEditGroup: ProjectGroup | undefined = iconEditGroupId
    ? groups.find((g) => g.id === iconEditGroupId)
    : undefined;

  const colorEditProject: Project | undefined = colorEditId
    ? projects.find((p) => p.id === colorEditId)
    : undefined;

  useEffect(() => {
    if (externalRenamingProjectId) {
      setRenamingId(externalRenamingProjectId);
      requestProjectRename(null);
    }
  }, [externalRenamingProjectId, requestProjectRename]);

  useEffect(() => {
    if (externalRenamingGroupId) {
      setRenamingGroup(externalRenamingGroupId);
      requestGroupRename(null);
    }
  }, [externalRenamingGroupId, requestGroupRename]);

  useEffect(() => {
    if (externalSnippetsProjectId) {
      setSnippetsProjectId(externalSnippetsProjectId);
      requestSnippetsDialog(null);
    }
  }, [externalSnippetsProjectId, requestSnippetsDialog]);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
  );

  const searchQuery = search.trim().toLowerCase();
  const matchesSearch = (p: Project) =>
    !searchQuery || p.name.toLowerCase().includes(searchQuery);

  // Quick-add (autoCwdName) projects always render at the very bottom in
  // their own section, regardless of groupId. They're ephemeral and
  // shouldn't mix with the user's curated layout.
  const autoCwdProjects = projects
    .filter((p) => p.autoCwdName)
    .filter(matchesSearch);
  const regularProjects = projects.filter((p) => !p.autoCwdName);
  const ungrouped = regularProjects
    .filter((p) => p.groupId === null)
    .filter(matchesSearch);
  const projectsByGroup = new Map<string, Project[]>();
  for (const g of groups) projectsByGroup.set(g.id, []);
  for (const p of regularProjects) {
    if (p.groupId && projectsByGroup.has(p.groupId) && matchesSearch(p)) {
      projectsByGroup.get(p.groupId)!.push(p);
    }
  }
  // Display-only sort; the stored order stays the user's manual one.
  // Quick-add projects are left alone — their label follows the cwd.
  if (sortByName) {
    ungrouped.sort(compareProjectNames);
    for (const list of projectsByGroup.values()) list.sort(compareProjectNames);
  }
  // Hide groups with no matching projects while searching.
  const visibleGroups = searchQuery
    ? groups.filter((g) => (projectsByGroup.get(g.id)?.length ?? 0) > 0)
    : groups;
  const noResults =
    searchQuery !== "" &&
    visibleGroups.length === 0 &&
    ungrouped.length === 0 &&
    autoCwdProjects.length === 0;

  function buildProjectMenu(projectId: string): MenuItem[] {
    const project = projects.find((p) => p.id === projectId);
    if (!project) return [];
    const items: MenuItem[] = [
      {
        label: "Rename",
        onClick: () => setRenamingId(projectId),
      },
      {
        label: "Change color",
        onClick: () => setColorEditId(projectId),
      },
      {
        label: "Snippets…",
        onClick: () => setSnippetsProjectId(projectId),
      },
      {
        label: "Open in file explorer",
        onClick: async () => {
          try {
            await openPath(project.path);
          } catch (err) {
            await message(
              `Could not open ${project.path}:\n${String(err)}`,
              { kind: "error", title: "Open failed" },
            );
          }
        },
      },
    ];
    // Move-to-group entries (inline list). Hide options that equal the
    // project's current group so the menu doesn't offer a no-op. Skip
    // entirely for quick-add projects — they're pinned to their own
    // bottom section.
    if (
      !project.autoCwdName &&
      (groups.length > 0 || project.groupId !== null)
    ) {
      if (project.groupId !== null) {
        items.push({
          label: "Move to: No group",
          onClick: () => void moveProjectToGroup(projectId, null),
        });
      }
      for (const g of groups) {
        if (g.id === project.groupId) continue;
        items.push({
          label: `Move to: ${g.name}`,
          onClick: () => void moveProjectToGroup(projectId, g.id),
        });
      }
    }
    items.push({ separator: true });
    items.push({
      label: "Remove",
      danger: true,
      onClick: async () => {
        const openTabCount = tabs.filter(
          (t) => t.projectId === projectId,
        ).length;
        const tabLine =
          openTabCount > 0
            ? `\nThis will close ${openTabCount} open tab${openTabCount === 1 ? "" : "s"}.`
            : "";
        const ok = await ask(
          `Remove project "${project.name}"?${tabLine}`,
          { kind: "warning", title: "Remove project" },
        );
        if (ok) await removeProject(projectId);
      },
    });
    return items;
  }

  function buildGroupMenu(groupId: string): MenuItem[] {
    const group = groups.find((g) => g.id === groupId);
    if (!group) return [];
    const idx = groups.findIndex((g) => g.id === groupId);
    const items: MenuItem[] = [
      {
        label: "Rename",
        onClick: () => setRenamingGroup(groupId),
      },
      {
        label: group.icon ? "Change icon…" : "Set icon…",
        onClick: () => setIconEditGroupId(groupId),
      },
      {
        label: "Add project here",
        onClick: () => onAddProject(groupId),
      },
    ];
    if (idx > 0) {
      items.push({
        label: "Move up",
        onClick: () => void reorderGroups(groupId, groups[idx - 1].id),
      });
    }
    if (idx < groups.length - 1) {
      items.push({
        label: "Move down",
        onClick: () => void reorderGroups(groupId, groups[idx + 1].id),
      });
    }
    // Redundant while the sidebar already displays every group sorted.
    if (!sortByName) {
      items.push({ separator: true });
      items.push({
        label: "Sort projects by name",
        onClick: () => void sortGroupProjects(groupId),
      });
    }
    items.push({ separator: true });
    items.push({
      label: "Remove group",
      danger: true,
      onClick: async () => {
        const projectsInGroup = projects.filter(
          (p) => p.groupId === groupId,
        ).length;
        const hint =
          projectsInGroup > 0
            ? `\n${projectsInGroup} project${projectsInGroup === 1 ? "" : "s"} will move to No group.`
            : "";
        const ok = await ask(
          `Remove group "${group.name}"?${hint}`,
          { kind: "warning", title: "Remove group" },
        );
        if (ok) await removeGroup(groupId);
      },
    });
    return items;
  }

  // Auto-expand a collapsed group when a dragged project hovers over its
  // header for more than 500 ms — then the user can drop inside it.
  const expandTimerRef = useRef<{
    groupId: string;
    timer: ReturnType<typeof setTimeout>;
  } | null>(null);

  function cancelExpandTimer() {
    if (expandTimerRef.current) {
      clearTimeout(expandTimerRef.current.timer);
      expandTimerRef.current = null;
    }
  }

  function onDragStart(event: DragStartEvent) {
    setActiveDragId(String(event.active.id));
  }

  function onDragOver(event: DragOverEvent) {
    const { active, over } = event;
    const activeId = String(active.id);
    // Only project drags trigger expansion — dragging a group header onto
    // another collapsed one isn't a "move into" semantic.
    if (activeId.startsWith("group-") || !over) {
      cancelExpandTimer();
      return;
    }
    const overId = String(over.id);
    if (!overId.startsWith("group-")) {
      cancelExpandTimer();
      return;
    }
    const groupId = overId.slice(6);
    const group = groups.find((g) => g.id === groupId);
    if (!group || !group.collapsed) {
      cancelExpandTimer();
      return;
    }
    // Same group still hovered — keep existing timer running.
    if (expandTimerRef.current?.groupId === groupId) return;
    cancelExpandTimer();
    expandTimerRef.current = {
      groupId,
      timer: setTimeout(() => {
        void toggleGroup(groupId);
        expandTimerRef.current = null;
      }, 500),
    };
  }

  function onDragEnd(event: DragEndEvent) {
    cancelExpandTimer();
    setActiveDragId(null);
    const { active, over } = event;
    if (!over) return;
    const activeId = String(active.id);
    const overId = String(over.id);
    if (activeId === overId) return;

    const activeIsGroup = activeId.startsWith("group-");
    const overIsGroup = overId.startsWith("group-");

    // Group <-> group drag: reorder groups.
    if (activeIsGroup && overIsGroup) {
      void reorderGroups(activeId.slice(6), overId.slice(6));
      return;
    }

    // Project dropped onto a group header: move project to that group.
    if (!activeIsGroup && overIsGroup) {
      const activeProject = projects.find((p) => p.id === activeId);
      // Quick-add projects live in the bottom section by definition;
      // refuse to file them under a regular group so the section stays
      // coherent.
      if (activeProject?.autoCwdName) return;
      void moveProjectToGroup(activeId, overId.slice(6));
      return;
    }

    // Project dropped onto another project.
    if (!activeIsGroup && !overIsGroup) {
      const activeProject = projects.find((p) => p.id === activeId);
      const overProject = projects.find((p) => p.id === overId);
      if (!activeProject || !overProject) return;
      // Don't let a quick-add project sneak into a regular project's
      // group (or vice versa) via cross-section drag.
      if (
        Boolean(activeProject.autoCwdName) !==
        Boolean(overProject.autoCwdName)
      ) {
        return;
      }
      if (activeProject.groupId !== overProject.groupId) {
        // Cross-group: reassign to the target's group. We don't try to
        // position precisely inside the target group — within-group order
        // can be fine-tuned with a second drag after the move.
        void moveProjectToGroup(activeId, overProject.groupId);
      } else if (!sortByName || activeProject.autoCwdName) {
        // While sorted by name a within-group reorder would be invisible.
        void reorderProjects(activeId, overId);
      }
    }
  }

  function projectDisplayName(p: Project): string {
    if (!p.autoCwdName) return p.name;
    // For the active project use the active tab; for inactive ones fall
    // back to the most recently active tab in that project. The cwd we
    // care about is the focused panel's, not the tab's "default" cwd.
    const tabId =
      activeProjectId === p.id ? activeTabId : lastActiveTabByProject[p.id];
    const tab = tabId ? tabs.find((t) => t.id === tabId) : undefined;
    const leafId = tab?.focusedLeafId ?? null;
    const cwd = leafId ? terminals[leafId]?.cwd : undefined;
    if (!cwd) return p.name;
    return cwdLabel(cwd);
  }

  const statusByProject = new Map<string, PanelStatus | null>();
  for (const t of tabs) {
    statusByProject.set(
      t.projectId,
      combineStatus(
        statusByProject.get(t.projectId) ?? null,
        tabStatus(t, terminals),
      ),
    );
  }

  function renderProjectRow(p: Project, opts: { indented?: boolean } = {}) {
    return (
      <ProjectRow
        key={p.id}
        project={p}
        displayName={projectDisplayName(p)}
        editing={renamingId === p.id}
        active={activeProjectId === p.id}
        status={statusByProject.get(p.id) ?? null}
        indented={!!opts.indented}
        highlight={searchQuery}
        onActivate={() => void openProject(p.id)}
        onContextMenu={(x, y) =>
          setCtx({ kind: "project", x, y, projectId: p.id })
        }
        onCommitRename={async (name) => {
          setRenamingId(null);
          await updateProject(p.id, { name });
        }}
        onCancelRename={() => setRenamingId(null)}
      />
    );
  }

  return (
    <>
      <div className="project-list">
        {projects.length === 0 && groups.length === 0 && (
          <div className="project-list__empty">
            No projects yet. Click + to add one.
          </div>
        )}

        <DndContext
          sensors={sensors}
          onDragStart={onDragStart}
          onDragOver={onDragOver}
          onDragEnd={onDragEnd}
          onDragCancel={() => {
            cancelExpandTimer();
            setActiveDragId(null);
          }}
          measuring={{
            droppable: { strategy: MeasuringStrategy.Always },
          }}
        >
          {/* Outer SortableContext makes group headers themselves drag-to-
              reorder. Each group's projects live in their own nested
              SortableContext so within-group reorder uses a sibling ID set. */}
          <SortableContext
            items={visibleGroups.map((g) => `group-${g.id}`)}
            strategy={verticalListSortingStrategy}
          >
            {visibleGroups.map((group) => {
              const groupProjects = projectsByGroup.get(group.id) ?? [];
              const expanded = searchQuery ? true : !group.collapsed;
              const groupStatus = groupProjects.reduce<PanelStatus | null>(
                (status, p) =>
                  combineStatus(status, statusByProject.get(p.id) ?? null),
                null,
              );
              return (
                <div key={group.id} className="project-group">
                  <GroupHeader
                    group={group}
                    projectCount={groupProjects.length}
                    editing={renamingGroup === group.id}
                    expanded={expanded}
                    // An expanded group shows each project's own status,
                    // so the aggregate next to its name would only repeat it.
                    status={expanded ? null : groupStatus}
                    onToggle={() => {
                      if (!searchQuery) void toggleGroup(group.id);
                    }}
                    onAdd={() => onAddProject(group.id)}
                    onContextMenu={(x, y) =>
                      setCtx({ kind: "group", x, y, groupId: group.id })
                    }
                    onCommitRename={async (name) => {
                      setRenamingGroup(null);
                      await renameGroup(group.id, name);
                    }}
                    onCancelRename={() => setRenamingGroup(null)}
                  />
                  {expanded && (
                    <SortableContext
                      items={groupProjects.map((p) => p.id)}
                      strategy={verticalListSortingStrategy}
                    >
                      {groupProjects.map((p) =>
                        renderProjectRow(p, { indented: true }),
                      )}
                    </SortableContext>
                  )}
                </div>
              );
            })}
          </SortableContext>

          {ungrouped.length > 0 && (
            <div
              className={`project-list__ungrouped ${
                visibleGroups.length > 0
                  ? "project-list__ungrouped--divided"
                  : ""
              }`}
            >
              <SortableContext
                items={ungrouped.map((p) => p.id)}
                strategy={verticalListSortingStrategy}
              >
                {ungrouped.map((p) => renderProjectRow(p))}
              </SortableContext>
            </div>
          )}

          {noResults && (
            <div className="project-list__empty">
              No projects match "{search}"
            </div>
          )}

          {autoCwdProjects.length > 0 && (
            <>
              <div className="project-list__separator" aria-hidden />
              <SortableContext
                items={autoCwdProjects.map((p) => p.id)}
                strategy={verticalListSortingStrategy}
              >
                {autoCwdProjects.map((p) => renderProjectRow(p))}
              </SortableContext>
            </>
          )}

          <DragOverlay dropAnimation={null}>
            {renderDragOverlay(activeDragId, projects, groups)}
          </DragOverlay>
        </DndContext>
      </div>

      {ctx && (
        <ContextMenu
          x={ctx.x}
          y={ctx.y}
          items={
            ctx.kind === "project"
              ? buildProjectMenu(ctx.projectId)
              : buildGroupMenu(ctx.groupId)
          }
          onClose={() => setCtx(null)}
        />
      )}

      <Modal
        open={!!colorEditProject}
        onClose={() => setColorEditId(null)}
        title={
          colorEditProject ? `Color: ${colorEditProject.name}` : undefined
        }
      >
        {colorEditProject && (
          <ColorPicker
            value={colorEditProject.color}
            onChange={async (color) => {
              await updateProject(colorEditProject.id, { color });
            }}
          />
        )}
      </Modal>

      <SnippetsDialog
        projectId={snippetsProjectId}
        onClose={() => setSnippetsProjectId(null)}
      />

      <GroupIconDialog
        open={!!iconEditGroup}
        initialIcon={iconEditGroup?.icon}
        groupName={iconEditGroup?.name ?? ""}
        onSave={(icon) => {
          if (iconEditGroupId) void setGroupIcon(iconEditGroupId, icon);
        }}
        onClose={() => setIconEditGroupId(null)}
      />
    </>
  );
}

/**
 * Build a floating clone of the active drag item. Used by `<DragOverlay>` so
 * the visual dragged item follows the cursor freely — without this,
 * cross-container drags would appear to "snap back" to the origin group
 * since dnd-kit's default is to animate the item inside its own
 * SortableContext.
 */
function renderDragOverlay(
  activeId: string | null,
  projects: Project[],
  groups: ProjectGroup[],
) {
  if (!activeId) return null;
  if (activeId.startsWith("group-")) {
    const group = groups.find((g) => g.id === activeId.slice(6));
    if (!group) return null;
    return (
      <div className="group-header group-header--dragging">
        <span className="group-header__folder" aria-hidden />
        <span className="group-header__name">{group.name}</span>
      </div>
    );
  }
  const project = projects.find((p) => p.id === activeId);
  if (!project) return null;
  const style: CSSProperties = {
    "--project-color": project.color,
    cursor: "grabbing",
  } as CSSProperties;
  return (
    <div className="project-row" style={style}>
      <span className="project-row__dot" aria-hidden />
      <span className="project-row__name">{project.name}</span>
    </div>
  );
}
