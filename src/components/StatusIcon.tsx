import type { PanelStatus } from "../utils/agentStatus";
import "./StatusIcon.css";

const LABELS: Record<PanelStatus, string> = {
  working: "Agent working",
  waiting: "Agent waiting for input",
  done: "Finished",
  failed: "Command failed",
  unread: "Activity",
};

export function StatusIcon({
  status,
  className,
}: {
  status: PanelStatus;
  className?: string;
}) {
  return (
    <span
      className={`status-icon status-icon--${status}${className ? ` ${className}` : ""}`}
      role="img"
      aria-label={LABELS[status]}
    >
      {status === "waiting" && (
        <svg viewBox="0 0 12 12" aria-hidden>
          <circle cx="6" cy="6" r="5.25" />
          <path d="M4.4 4.7a1.6 1.6 0 1 1 2.3 1.45C6.2 6.4 6 6.65 6 7.2" />
          <path d="M6 8.8v.01" />
        </svg>
      )}
      {status === "done" && (
        <svg viewBox="0 0 12 12" aria-hidden>
          <path d="M2.2 6.4 4.8 9l5-5.6" />
        </svg>
      )}
    </span>
  );
}
