import React from 'react';
import { AlertTriangle, RefreshCw, Home } from 'lucide-react';

export interface ErrorInfoLike {
  componentStack?: string | null;
}

export interface ErrorBoundaryProps {
  children: React.ReactNode;
  sectionTitle?: string;
  resetKey?: string | number;
  onNavigateHome?: () => void;
  onError?: (error: Error, errorInfo: ErrorInfoLike) => void;
  fallback?:
    | React.ReactNode
    | ((args: { error: Error; resetError: () => void }) => React.ReactNode);
}

interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
}

export class ErrorBoundary extends React.Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  declare readonly props: Readonly<ErrorBoundaryProps>;
  declare state: ErrorBoundaryState;
  declare setState: (
    state:
      | ErrorBoundaryState
      | Partial<ErrorBoundaryState>
      | ((prevState: Readonly<ErrorBoundaryState>) => Partial<ErrorBoundaryState> | null)
  ) => void;

  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = {
      hasError: false,
      error: null
    };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      error
    };
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfoLike): void {
    if (this.props.onError) {
      try {
        this.props.onError(error, errorInfo);
      } catch {
        // ignore secondary callback error
      }
    }
    if (typeof console !== 'undefined' && typeof console.error === 'function') {
      console.error(
        `[ErrorBoundary:${this.props.sectionTitle || 'screen'}]`,
        error,
        errorInfo?.componentStack
      );
    }
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, error: null });
    }
  }

  resetError = (): void => {
    this.setState({ hasError: false, error: null });
  };

  render(): React.ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const activeError = this.state.error || new Error('حدث خطأ غير متوقع في عرض هذه الشاشة.');

    if (this.props.fallback) {
      return typeof this.props.fallback === 'function'
        ? this.props.fallback({ error: activeError, resetError: this.resetError })
        : this.props.fallback;
    }

    const title = this.props.sectionTitle
      ? `تعذر عرض قسم (${this.props.sectionTitle})`
      : 'حدث خطأ غير متوقع في هذه الشاشة';

    return (
      <div
        role="alert"
        data-testid="error-boundary-fallback"
        dir="rtl"
        className="bg-white rounded-2xl border-2 border-rose-200 p-6 sm:p-8 shadow-xs max-w-2xl mx-auto my-6 text-center space-y-4"
      >
        <div className="w-12 h-12 mx-auto rounded-2xl bg-rose-50 border border-rose-200 flex items-center justify-center text-rose-600">
          <AlertTriangle className="w-6 h-6" />
        </div>

        <div className="space-y-1.5">
          <h2 className="text-base sm:text-lg font-black text-slate-900">{title}</h2>
          <p className="text-xs sm:text-sm text-slate-600 leading-relaxed">
            تم عزل الخطأ لحماية بقية النظام والبيانات المحاسبية. يمكنك إعادة تحميل هذه الشاشة أو الانتقال إلى قسم آخر دون فقدان أي بيانات.
          </p>
        </div>

        {activeError.message && (
          <div className="bg-slate-50 border border-slate-200 rounded-xl px-4 py-2.5 text-xs text-rose-700 font-mono break-words text-right">
            {activeError.message}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-center gap-2.5 pt-2">
          <button
            type="button"
            onClick={this.resetError}
            className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold transition-colors cursor-pointer shadow-xs"
          >
            <RefreshCw className="w-4 h-4" />
            <span>إعادة تحميل الشاشة</span>
          </button>

          {this.props.onNavigateHome && (
            <button
              type="button"
              onClick={() => {
                this.resetError();
                this.props.onNavigateHome?.();
              }}
              className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-bold transition-colors cursor-pointer"
            >
              <Home className="w-4 h-4" />
              <span>العودة للوحة الرئيسية</span>
            </button>
          )}
        </div>
      </div>
    );
  }
}
