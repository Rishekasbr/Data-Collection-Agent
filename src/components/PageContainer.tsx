import type { ReactNode } from 'react';

interface PageContainerProps {
  id?: string;
  className?: string;
  children: ReactNode;
}

export function PageContainer({ id, className = '', children }: PageContainerProps) {
  return (
    <div id={id} className={`page-container${className ? ` ${className}` : ''}`}>
      {children}
    </div>
  );
}
