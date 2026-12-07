import type {
  DeadLetterAdminRepository,
  DeadLetterFilter,
  DeadLetterStatus,
} from '@/modules/operations/repositories/dead-letter-admin.repository.js';

export type ListDeadLettersInput = DeadLetterFilter & {
  status: DeadLetterStatus;
  page: number;
  limit: number;
};

export class ListDeadLettersUseCase {
  private readonly deadLetters: Pick<DeadLetterAdminRepository, 'list'>;

  constructor({ deadLetters }: { deadLetters: Pick<DeadLetterAdminRepository, 'list'> }) {
    this.deadLetters = deadLetters;
  }

  execute(input: ListDeadLettersInput) {
    return this.deadLetters.list(input);
  }
}
