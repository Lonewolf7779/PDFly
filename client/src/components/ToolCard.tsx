import type { ComponentType } from 'react';
import { ArrowUpRight } from 'lucide-react';
import type { ToolConfig } from '../types';

type Props = {
  tool: ToolConfig & { icon: ComponentType<{ size?: number; strokeWidth?: number }> };
  onClick: () => void;
};

export function ToolCard({ tool, onClick }: Props) {
  const Icon = tool.icon;
  return (
    <button type="button" className={`tool-card accent-${tool.accent}`} onClick={onClick}>
      <span className="tool-card-icon">
        <Icon size={26} strokeWidth={1.8} />
      </span>
      <span className="tool-card-body">
        <span className="tool-card-title-row">
          <span className="tool-card-title">{tool.name}</span>
          {tool.badge && <span className="tool-card-badge">{tool.badge}</span>}
        </span>
        <span className="tool-card-description">{tool.description}</span>
      </span>
      <span className="tool-card-arrow" aria-hidden="true">
        <ArrowUpRight size={18} />
      </span>
    </button>
  );
}
