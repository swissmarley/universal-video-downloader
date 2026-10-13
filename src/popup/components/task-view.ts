/** Renders the state of one download task: progress, outcome, errors and its actions. */
import type { DownloadTask, TaskState } from '../../shared/types';
import { h, setHidden, setText } from './dom';
import { isTaskActive, taskNumbers, taskStage } from './format';

export interface TaskHandlers {
  onCancel(taskId: string): void;
  onShow(taskId: string): void;
  onDismiss(taskId: string): void;
}

export class TaskView {
  readonly element: HTMLDivElement;
  private readonly stage = h('span', { class: 'task__stage' });
  private readonly numbers = h('span', { class: 'task__numbers' });
  private readonly progress = h('progress', { class: 'task__progress', attrs: { max: '1' } });
  private readonly message = h('p', { class: 'task__message' });
  private readonly suggestion = h('p', { class: 'task__message' });
  private readonly warnings = h('ul', { class: 'task__warnings' });
  private readonly buttons = h('div', { class: 'task__buttons' });
  private renderedState: TaskState | null = null;
  private renderedWarnings = '';
  private taskId = '';

  constructor(private readonly handlers: TaskHandlers) {
    this.element = h('div', { class: 'task' }, [
      h('div', { class: 'task__head' }, [this.stage, this.numbers]),
      this.progress,
      this.message,
      this.suggestion,
      this.warnings,
      this.buttons,
    ]);
  }

  update(task: DownloadTask): void {
    this.taskId = task.id;
    this.element.dataset.state = task.state;
    setText(this.stage, taskStage(task));
    setText(this.numbers, taskNumbers(task));

    const active = isTaskActive(task);
    setHidden(this.progress, !active);
    if (active) {
      this.progress.setAttribute('aria-label', `${taskStage(task)}: ${task.title}`);
      if (task.progress.fraction !== undefined && task.state !== 'queued') this.progress.value = task.progress.fraction;
      else this.progress.removeAttribute('value');
    }

    let message = '';
    let suggestion = '';
    if (task.state === 'completed') {
      message = [task.filename ? `Saved as ${task.filename}.` : '', task.outcome ?? ''].filter(Boolean).join(' ');
    } else if (task.error && task.state !== 'cancelled') {
      message = task.error.message;
      suggestion = task.error.suggestion ?? '';
    } else if (active && task.formatLabel) {
      message = task.formatLabel;
    }
    setText(this.message, message);
    setHidden(this.message, message === '');
    this.message.classList.toggle('task__message--error', task.state === 'failed' || task.state === 'interrupted');
    setText(this.suggestion, suggestion);
    setHidden(this.suggestion, suggestion === '');

    const warnings = task.state === 'completed' ? task.warnings : [];
    const signature = warnings.join('\n');
    if (signature !== this.renderedWarnings) {
      this.renderedWarnings = signature;
      this.warnings.replaceChildren(...warnings.map((warning) => h('li', { text: warning })));
    }
    setHidden(this.warnings, warnings.length === 0);

    if (this.renderedState !== task.state) {
      this.renderedState = task.state;
      this.renderButtons(task);
    }
  }

  private button(label: string, onClick: () => void): HTMLButtonElement {
    const button = h('button', { class: 'btn', text: label, attrs: { type: 'button' } });
    button.addEventListener('click', onClick);
    return button;
  }

  private renderButtons(task: DownloadTask): void {
    const buttons: HTMLButtonElement[] = [];
    if (isTaskActive(task)) {
      buttons.push(this.button('Cancel', () => this.handlers.onCancel(this.taskId)));
    } else {
      if (task.state === 'completed' && task.downloadId !== undefined) {
        buttons.push(this.button('Show in folder', () => this.handlers.onShow(this.taskId)));
      }
      buttons.push(this.button('Remove', () => this.handlers.onDismiss(this.taskId)));
    }
    this.buttons.replaceChildren(...buttons);
  }
}
