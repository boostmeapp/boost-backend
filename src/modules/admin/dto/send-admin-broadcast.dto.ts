import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsEnum,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

import { BroadcastAudience } from '../../../database/schemas/admin/admin-broadcast.schema';
import { ADMIN_MESSAGE_MAX_LENGTH } from './send-admin-message.dto';

// Every field must be declared: main.ts runs forbidNonWhitelisted, so an
// undeclared one is a 400.
export class SendAdminBroadcastDto {
  // Trimmed first, so a message of only spaces is rejected as empty.
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(ADMIN_MESSAGE_MAX_LENGTH)
  text: string;

  @IsEnum(BroadcastAudience)
  audience: BroadcastAudience;

  /** true: report how many users would receive it, and send nothing. */
  @IsOptional()
  @IsBoolean()
  dryRun?: boolean;
}
