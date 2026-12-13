import { Transform } from 'class-transformer';
import { IsMongoId, IsNotEmpty, IsString, MaxLength } from 'class-validator';

/** The longest text an admin message may carry. */
export const ADMIN_MESSAGE_MAX_LENGTH = 2000;

// Every field must be declared: main.ts runs forbidNonWhitelisted, so an
// undeclared one is a 400.
export class SendAdminMessageDto {
  @IsMongoId()
  userId: string;

  // Trimmed first, so a message of only spaces is rejected as empty.
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(ADMIN_MESSAGE_MAX_LENGTH)
  text: string;
}
