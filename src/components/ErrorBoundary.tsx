import React, { Component, ErrorInfo, ReactNode } from 'react';
import { AlertTriangle, RefreshCw, RotateCcw } from 'lucide-react';
import { Button } from '@/components/ui/button';

interface Props {
  children: ReactNode;
  title?: string;
}

interface State {
  hasError: boolean;
  errorMessage: string;
}

export class ErrorBoundary extends Component<Props, State> {
  public state: State = {
    hasError: false,
    errorMessage: '',
  };

  public static getDerivedStateFromError(error: Error): State {
    return {
      hasError: true,
      errorMessage: error?.message || 'An unexpected rendering error occurred.',
    };
  }

  public componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error('[BentoTrade ErrorBoundary]:', error, errorInfo);
  }

  private handleReset = () => {
    this.setState({ hasError: false, errorMessage: '' });
  };

  private handleReload = () => {
    window.location.reload();
  };

  public render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-[320px] w-full rounded-2xl bg-zinc-950 border border-rose-500/30 p-8 flex flex-col items-center justify-center text-center font-mono space-y-4">
          <div className="w-12 h-12 rounded-xl bg-rose-500/10 border border-rose-500/30 flex items-center justify-center text-rose-400">
            <AlertTriangle size={24} />
          </div>
          <div className="space-y-1.5 max-w-md">
            <h2 className="text-base font-bold text-zinc-100 uppercase tracking-wider">
              {this.props.title || 'Module Recovery Mode'}
            </h2>
            <p className="text-xs text-zinc-400 leading-relaxed">
              {this.state.errorMessage}
            </p>
          </div>
          <div className="flex items-center gap-3 pt-2">
            <Button
              type="button"
              variant="outline"
              onClick={this.handleReset}
              className="border-zinc-800 bg-zinc-900 hover:bg-zinc-800 text-zinc-200 text-xs rounded-xl"
            >
              <RotateCcw size={14} className="mr-1.5" />
              Retry Module
            </Button>
            <Button
              type="button"
              onClick={this.handleReload}
              className="bg-emerald-500 hover:bg-emerald-400 text-zinc-950 font-bold text-xs rounded-xl"
            >
              <RefreshCw size={14} className="mr-1.5" />
              Reload Terminal
            </Button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}

export default ErrorBoundary;
