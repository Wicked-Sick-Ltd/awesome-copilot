# Jupyter Notebooks

Create, edit, run, save, and checkpoint Jupyter notebooks in an interactive GitHub Copilot canvas.

![Jupyter Notebooks canvas showing Markdown, Python code, and execution output](assets/preview.png)

## What it does

- Opens existing `.ipynb` files from the current workspace.
- Creates code, Markdown, and raw cells with reorder, duplicate, undo, and redo controls.
- Runs Python cells through a fresh isolated process with bounded resources and captured rich output.
- Saves, renames, and duplicates notebooks as standard `.ipynb` files.
- Creates persistent checkpoints that can be restored from the canvas.

## Requirements

- Python 3 available as `python3` or `python`.
- On Linux, a 64-bit x86_64 or aarch64 Python with `ctypes` and seccomp support. Cell execution is refused when the process filter cannot be installed.
- The `@github/copilot-sdk` package installed with the extension.

## Install

Ask Copilot to install the committed extension:

```text
Install this extension: https://github.com/github/awesome-copilot/tree/main/extensions/jupyter-notebooks
```

Reload extensions, then ask Copilot to open the `jupyter-notebooks` canvas.

## Agent actions

The canvas provides actions for notebook lifecycle, workspace files, cell editing, execution, runtime selection, and checkpoints. Use `get_notebook` to inspect the current state before editing a cell.

## Security and local data

Notebook execution uses Python isolated mode in a fresh temporary directory. Before any cell runs, the operating system is told to refuse process creation for the runner: a seccomp filter on Linux (x86_64 and aarch64) denies `fork`, `vfork`, `execve`, `execveat`, and non-thread `clone`; a job object limited to one active process is used on Windows; and a sandbox profile denying `process-fork` and `process-exec` is applied on macOS. If that lock cannot be applied, cells are not run. The runner also applies CPU, file-size, and open-file limits where the platform supports them, caps captured output, and stops execution after 30 seconds. Cells also cannot signal, trace, or change the limits of other processes: the runner's audit hook rejects those calls, and the operating system also refuses them where it can: a second seccomp filter on Linux, and the sandbox profile on macOS, which allows a cell to signal only itself. On Windows this rests on the audit hook alone.

On Linux and macOS the runner asks the kernel to confine filesystem writes to that temporary directory before any cell runs (Landlock on Linux, Seatbelt on macOS). Cells and any programs they start cannot create, write to, rename, or remove files, directories, links, or named pipes anywhere else. If the sandbox cannot be enabled, for example on a Linux kernel without Landlock, the canvas refuses to run cells and reports `sandbox_unavailable`. A notebook's saved runtime can only be `python3` or `python`.

Cells can only change files inside that temporary directory. Timestamp, file-flag, extended-attribute, link, rename, and working-directory changes must name a path inside it without `..`, cannot go through file descriptors or `dir_fd`, and symlinks must point inside it without `..`.

The local canvas server binds to `127.0.0.1`, protects requests with a per-instance capability token, validates action origins, and sends a restrictive content security policy. Notebook state and checkpoints stay in the active Copilot workspace.
