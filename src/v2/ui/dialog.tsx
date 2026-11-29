import { useEffect, useRef, useState, type ReactNode } from 'react';

/**
 * 二次确认框。
 *
 * 只用来拦「不可撤销」的动作：删除后端、用备份整体替换学习库。
 * 三件事必须做到，缺一样这个框就比 window.confirm 更糟：
 *
 *  1. 初始焦点落在「取消」上 —— 回车不该等于确认
 *  2. 执行中不可关闭、不可重复点 —— 连点两次不会删两遍
 *  3. 失败时错误留在框里，不关框 —— 用户需要知道为什么没成
 *
 * 用原生 <div role="dialog"> 而不是 <dialog>：后者的 showModal()
 * 在 Electron 与某些 Edge 版本上会吃掉 Escape 键，得再补一层。
 */
/**
 * 第二个动作（2026-11-30，删资料时用户要求「两个选择按钮」）。
 *
 * ## 为什么加在这里而不是另写一个弹窗
 *
 * 这个框的三条规矩（初始焦点在取消、执行中不可关、失败留在框里）是
 * 一次删除不出错的全部依据。复制一份弹窗等于把这三条重写一遍，
 * 早晚有一份会漏。所以这里只多一个**并行的**动作，规矩共用一套：
 * 两个动作共用一个 busy 状态与一个错误槽，谁在跑就两个按钮一起锁上。
 *
 * 语义上它比 `onConfirm` 更重（删得更多），所以画成描边的次要按钮，
 * 填充的危险色仍留给「默认该点的那个」。
 */
export interface ConfirmSecondaryAction {
  label: string;
  /** 执行中的按钮文字；缺省是「处理中…」 */
  busyLabel?: string;
  /** 没有可删的关联物时置 true —— 按钮留着但点不动，避免两个按钮做同一件事 */
  disabled?: boolean;
  onAction: () => void | Promise<void>;
}

export interface ConfirmDialogProps {
  title: string;
  /** 一句话讲清「会发生什么」，不是「确定吗」 */
  description?: ReactNode;
  children?: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  tone?: 'primary' | 'danger';
  blocked?: boolean;
  secondaryAction?: ConfirmSecondaryAction;
  onConfirm: () => void | Promise<void>;
  onClose: () => void;
}

export function ConfirmDialog({
  title,
  description,
  children,
  confirmLabel,
  cancelLabel = '取消',
  tone = 'danger',
  blocked = false,
  secondaryAction,
  onConfirm,
  onClose,
}: ConfirmDialogProps) {
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const alive = useRef(true);
  /*
   * 哪个动作在跑（而不是「在不在跑」）：两个动作共用一个错误槽，
   * 但按钮上要显示各自的「处理中…」，否则用户看不出点的是哪个。
   */
  const [busy, setBusy] = useState<null | 'confirm' | 'secondary'>(null);
  const [error, setError] = useState<string | null>(null);
  const locked = busy !== null || blocked;

  useEffect(() => {
    alive.current = true;
    cancelRef.current?.focus();
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || locked) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [locked, onClose]);

  const run = async (which: 'confirm' | 'secondary') => {
    if (locked) return;
    setBusy(which);
    setError(null);
    try {
      if (which === 'confirm') {
        await onConfirm();
      } else {
        await secondaryAction?.onAction();
      }
      // 成功后由调用方关闭；这里不主动 onClose，
      // 因为调用方可能要先刷新数据再关。
    } catch (err) {
      if (alive.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (alive.current) setBusy(null);
    }
  };

  return (
    <div className="set-modal">
      <button
        type="button"
        className="set-modal__scrim"
        aria-label="关闭"
        onClick={() => {
          if (!locked) onClose();
        }}
      />
      <div
        className="set-modal__box"
        role="dialog"
        aria-modal="true"
        aria-labelledby="set-modal-title"
      >
        <h2 className="set-modal__title" id="set-modal-title">
          {title}
        </h2>
        {description ? <p className="set-modal__desc">{description}</p> : null}
        {children}
        {error ? (
          <p className="set-inline set-inline--error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="set-modal__actions">
          <button
            ref={cancelRef}
            type="button"
            className="btn-ghost"
            onClick={onClose}
            disabled={locked}
          >
            {cancelLabel}
          </button>
          {secondaryAction ? (
            <button
              type="button"
              className="btn-ghost set-modal__aside"
              onClick={() => void run('secondary')}
              disabled={locked || secondaryAction.disabled}
            >
              {busy === 'secondary'
                ? (secondaryAction.busyLabel ?? '处理中…')
                : secondaryAction.label}
            </button>
          ) : null}
          <button
            type="button"
            className={`btn-fill btn-fill--sm${tone === 'danger' ? ' btn-fill--danger' : ''}`}
            onClick={() => void run('confirm')}
            disabled={locked}
          >
            {busy === 'confirm' ? '处理中…' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
