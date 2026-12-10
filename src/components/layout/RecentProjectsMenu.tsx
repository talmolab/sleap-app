/**
 * Recent Projects dropdown items for WelcomeScreen's `Open Project ▾` split
 * button (desktop only). Returns null in the browser or when the list is empty.
 */

import { Clock, Trash2 } from "lucide-react";
import {
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { isTauri } from "@/lib/platform";
import {
  formatRecentProjectFolder,
  openRecentProject,
} from "@/lib/recentProjects";
import { useAppStore } from "@/stores/appStore";

export function RecentProjectsMenuItems() {
  const recentProjects = useAppStore((s) => s.recentProjects);
  const clearRecentProjects = useAppStore((s) => s.clearRecentProjects);

  if (!isTauri || recentProjects.length === 0) return null;

  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
        Recent Projects
      </DropdownMenuLabel>
      {recentProjects.map((project) => {
        const folder = formatRecentProjectFolder(project.path);
        return (
          <DropdownMenuItem
            key={project.path}
            title={project.path}
            className="max-w-72 items-start"
            onSelect={() => void openRecentProject(project.path)}
          >
            <Clock className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="min-w-0 flex-1">
              <div className="truncate">{project.name}</div>
              {folder && (
                <div className="truncate text-xs text-muted-foreground">
                  {folder}
                </div>
              )}
            </div>
          </DropdownMenuItem>
        );
      })}
      <DropdownMenuSeparator />
      <DropdownMenuItem
        className="text-muted-foreground"
        onSelect={() => clearRecentProjects()}
      >
        <Trash2 className="h-4 w-4" />
        Clear recent
      </DropdownMenuItem>
    </>
  );
}
