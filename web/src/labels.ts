export function evolutionStatusLabel(status: string): string {
  switch (status) {
    case 'active':
      return '现行';
    case 'superseded':
      return '已演进';
    case 'disputed':
      return '有争议';
    default:
      return status;
  }
}

export function unitTypeLabel(unitType: string): string {
  switch (unitType.toLowerCase()) {
    case 'decision':
      return '决策';
    case 'learning':
      return '经验';
    case 'procedure':
      return '流程';
    case 'fact':
      return '事实';
    case 'event':
      return '事件';
    case 'preference':
      return '偏好';
    case 'context':
      return '上下文';
    case 'memory':
      return '记忆';
    default:
      return unitType;
  }
}

export function schemaTierLabel(tier: string): string {
  switch (tier) {
    case 'full':
      return '完整结构';
    case 'base':
      return '基础结构';
    default:
      return '自由格式';
  }
}

export function profileLabel(profile: string): string {
  switch (profile) {
    case 'design':
      return '设计';
    case 'attribution':
      return '归因';
    case 'solution':
      return '方案';
    case 'procedure':
      return '流程';
    case 'general':
      return '通用';
    default:
      return profile;
  }
}
