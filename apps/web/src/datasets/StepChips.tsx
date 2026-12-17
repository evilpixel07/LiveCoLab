import type { PipelineStep, StepNote, TableColumn } from "@livecolab/shared";
import { AlertIcon, CloseIcon } from "../components/icons";
import { describeSteps, STEP_TYPE_LABELS } from "./steps";

/**
 * The dataset's steps as chips, in the order they run. With `onRemove`, each chip has a remove
 * button (editors); without it, the chips only show the steps (viewers, and the chart editor).
 * The step that cannot run carries its message; a cast notes the values it left empty.
 */
export function StepChips({
  columns,
  steps,
  failedStep = null,
  notes = [],
  disabled = false,
  onRemove,
  label = "Data steps",
}: {
  columns: readonly TableColumn[];
  steps: readonly PipelineStep[];
  failedStep?: { stepId: string; message: string } | null;
  notes?: readonly StepNote[];
  disabled?: boolean;
  onRemove?: (step: PipelineStep) => void;
  label?: string;
}) {
  const described = describeSteps(columns, steps);
  return (
    <ol className="step-chips" aria-label={label}>
      {described.map(({ step, text }, index) => {
        const failed = failedStep?.stepId === step.id ? failedStep.message : null;
        const emptied = notes.find((note) => note.stepId === step.id)?.count ?? 0;
        const kind = STEP_TYPE_LABELS[step.type];
        return (
          <li
            key={step.id}
            className={`step-chip step-chip-${step.type}${failed === null ? "" : " step-chip-failed"}`}
          >
            <span className="step-chip-kind">{`${index + 1}. ${kind}`}</span>
            <span className="step-chip-text">{text}</span>
            {emptied > 0 ? (
              <span className="step-chip-note">
                {emptied === 1
                  ? "1 value left empty"
                  : `${emptied.toLocaleString()} values left empty`}
              </span>
            ) : null}
            {failed === null ? null : (
              <span className="step-chip-error">
                <AlertIcon small />
                {failed}
              </span>
            )}
            {onRemove === undefined ? null : (
              <button
                type="button"
                className="step-chip-remove"
                aria-label={`Remove step ${index + 1}: ${kind}, ${text}`}
                aria-disabled={disabled || undefined}
                onClick={() => {
                  if (!disabled) onRemove(step);
                }}
              >
                <CloseIcon small />
              </button>
            )}
          </li>
        );
      })}
    </ol>
  );
}
