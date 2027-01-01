# PostKit

PostKit processes local media and audio rendered from a Premiere Pro sequence.

## Language

**Workflow**: An ordered set of processing steps for local files or a Premiere Pro timeline.

**Workflow output**: A file kept after a **Workflow** finishes processing. A converted SDR video remains an output even when later steps process its audio.

**Send to Premiere Pro**: An optional final **Workflow** step that imports results into the original project's bin. After transcription, only SRT captions go to Premiere. Every **Workflow output** stays on disk.

**Workflow readiness**: Whether the installed models, runtimes and devices can run the selected **Workflow** steps.

**Batch**: A set of files submitted together to a standalone tool. A retry runs unfinished items, while an explicit repeat runs completed items again.

**Selected clips**: The audible timeline clips selected in the active Premiere Pro sequence for a **Workflow** export. Several clips can reference the same source file.

**Model owner**: The PostKit tool a downloaded model belongs to, even when several tools share a folder.
