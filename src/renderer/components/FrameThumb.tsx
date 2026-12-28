import { useState, type ReactNode } from 'react';
import { frameUrl } from '../frame.js';

/**
 * 证据帧缩略图：只接受内容哈希，由主进程的 `capyagent-frame://` 协议提供字节。
 * 哈希缺失、格式不对或协议读不到内容时不渲染破图，改为哈希占位
 * （TRD §7.5.1「帧被清理显示哈希占位与帧不可用」）。
 */
export type FrameThumbProps = {
  readonly sha256: string | undefined;
  readonly alt: string;
};

export function FrameThumb(props: FrameThumbProps): ReactNode {
  const [failed, setFailed] = useState(false);
  const url = frameUrl(props.sha256);
  if (url === undefined) return null;
  if (failed) {
    return (
      <div className="frame-placeholder" role="img" aria-label={props.alt}>
        <span>{props.alt}</span>
        <code>{props.sha256?.slice(0, 12)}</code>
      </div>
    );
  }
  return (
    <img
      className="frame-thumb"
      src={url}
      alt={props.alt}
      loading="lazy"
      onError={() => setFailed(true)}
    />
  );
}
