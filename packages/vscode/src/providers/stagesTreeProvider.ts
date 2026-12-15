import type * as vscode from 'vscode';
import {
  getLatestActiveStageIndex,
  type LoadedProject,
  type LoadedStage,
} from '@hyperskill-anywhere/core';
import type { SwitchStageCommandArg } from '../types';

export interface StageTreeNode {
  kind: 'stage';
  stage: LoadedStage;
  isCurrent: boolean;
  isLatestActive: boolean;
}

export class StagesTreeProvider implements vscode.TreeDataProvider<StageTreeNode> {
  private readonly onDidChangeEmitter: vscode.EventEmitter<StageTreeNode | undefined | null | void>;
  readonly onDidChangeTreeData: vscode.Event<StageTreeNode | undefined | null | void>;

  constructor(
    private readonly vscodeApi: typeof vscode,
    private readonly getProject: () => LoadedProject | null,
  ) {
    this.onDidChangeEmitter = new vscodeApi.EventEmitter<StageTreeNode | undefined | null | void>();
    this.onDidChangeTreeData = this.onDidChangeEmitter.event;
  }

  refresh(): void {
    this.onDidChangeEmitter.fire();
  }

  dispose(): void {
    this.onDidChangeEmitter.dispose();
  }

  getChildren(element?: StageTreeNode): StageTreeNode[] {
    if (element) return [];
    const project = this.getProject();
    if (!project) return [];
    const latestActiveStage = getLatestActiveStageIndex(project.stages);
    return project.stages.map((stage) => ({
      kind: 'stage',
      stage,
      isCurrent: stage.index === project.currentStageIndex,
      isLatestActive: stage.index === latestActiveStage,
    }));
  }

  getTreeItem(element: StageTreeNode): vscode.TreeItem {
    const { stage, isCurrent, isLatestActive } = element;
    const item = new this.vscodeApi.TreeItem(
      `${stage.index}. ${stage.title}`,
      this.vscodeApi.TreeItemCollapsibleState.None,
    );

    const status = stage.taskInfo.status;
    const statusText = status === 'Solved' ? 'Solved' : status === 'Failed' ? 'Failed' : 'Unchecked';
    item.description = isCurrent
      ? `● Active • ${statusText}`
      : isLatestActive
        ? `Latest Active • ${statusText}`
        : statusText;
    item.contextValue = 'stageItem';

    if (status === 'Solved') {
      item.iconPath = new this.vscodeApi.ThemeIcon(
        'pass-filled',
        new this.vscodeApi.ThemeColor('testing.iconPassed'),
      );
    } else if (status === 'Failed') {
      item.iconPath = new this.vscodeApi.ThemeIcon(
        'error',
        new this.vscodeApi.ThemeColor('testing.iconFailed'),
      );
    } else if (isCurrent) {
      item.iconPath = new this.vscodeApi.ThemeIcon(
        'arrow-circle-right',
        new this.vscodeApi.ThemeColor('charts.blue'),
      );
    } else {
      item.iconPath = new this.vscodeApi.ThemeIcon(
        'circle-outline',
        new this.vscodeApi.ThemeColor('descriptionForeground'),
      );
    }

    const tooltipLines = [
      `**Stage ${stage.index}: ${stage.title}**`,
      `- Status: \`${statusText}\`${isCurrent ? ' *(Active)*' : isLatestActive ? ' *(Latest Active)*' : ''}`,
      `- Storage Ref: \`${stage.storageRef}\``,
      `- Step ID: \`${stage.stepId || 'N/A'}\``,
      `- Tracked Files: ${stage.taskInfo.files.length}`,
    ];
    if (stage.taskInfo.feedback?.message) {
      const preview = stage.taskInfo.feedback.message.split(/\r?\n/)[0].slice(0, 140);
      tooltipLines.push(`- Last Feedback: ${preview}`);
    }
    const md = new this.vscodeApi.MarkdownString(tooltipLines.join('\n'));
    md.isTrusted = false;
    item.tooltip = md;

    const arg: SwitchStageCommandArg = {
      stageIndex: stage.index,
      title: stage.title,
    };
    item.command = {
      command: 'hyperskill.switchStage',
      title: 'Switch Stage',
      arguments: [arg],
    };

    return item;
  }
}
