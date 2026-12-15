import type { ReactNode } from 'react';

interface PageHeaderProps {
  icon: ReactNode;
  title: string;
  subtitle?: string;
  actions?: ReactNode;
  titleTooltip?: string;
}

export function PageHeader({ icon, title, subtitle, actions, titleTooltip }: PageHeaderProps) {
  return (
    <div className="page-header">
      <div className="page-header__main">
        <h2 className="page-header__title" title={titleTooltip}>
          <span className="page-header__icon" aria-hidden="true">
            {icon}
          </span>
          <span>{title}</span>
        </h2>
        {subtitle && <p className="page-header__subtitle">{subtitle}</p>}
      </div>
      {actions && <div className="page-header__actions">{actions}</div>}
    </div>
  );
}
