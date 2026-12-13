import {
  Body,
  Controller,
  Post,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  BadRequestException,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { UploadService } from './upload.service';
import { JwtAuthGuard } from '../../common/guards';
import { CurrentUser } from '../../common/decorators';
import { User } from '../../database/schemas/user/user.schema';
import { PresignUploadDto, UploadType } from './dto';
import { UsersService } from '../users/users.service';

// The labels iOS and Android put on an AAC recording in an MP4 container.
const VOICE_NOTE_MIME_TYPES = [
  'audio/mp4',
  'audio/m4a',
  'audio/x-m4a',
  'audio/aac',
  'audio/mp4a-latm',
];

@Controller('upload')
@UseGuards(JwtAuthGuard)
export class UploadController {
  constructor(
    private readonly uploadService: UploadService,
    private readonly usersService: UsersService, // ✅ ADD
  ) {}

  // Direct-to-S3 for video: the API authorises and bounds, but never sees a media byte.
  @Post('presign')
  async presign(@CurrentUser() user: User, @Body() dto: PresignUploadDto) {
    const presigned = await this.uploadService.generatePresignedPost(
      user.id,
      dto,
    );
    return { success: true, ...presigned };
  }

  // ✅ SINGLE FINAL ENDPOINT FOR PROFILE IMAGES
  @Post('profile-image')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(), // ✅ REQUIRED
      limits: { fileSize: 1 * 1024 * 1024 }, // 1MB
      fileFilter: (_, file, cb) => {
        if (!file.mimetype.startsWith('image/')) {
          return cb(
            new BadRequestException('Only image files allowed'),
            false,
          );
        }
        cb(null, true);
      },
    }),
  )
  async uploadProfileImage(
    @CurrentUser() user: User,
    @UploadedFile() file: Express.Multer.File,
  ) {
    if (!file?.buffer) {
      throw new BadRequestException('Image file is required');
    }

    // 1️⃣ Upload to S3
    const { url } = await this.uploadService.uploadFile(
      user.id,
      UploadType.PROFILE_IMAGE,
      file,
    );

    // 2️⃣ SAVE URL DIRECTLY IN USER TABLE ✅
    const updatedUser = await this.usersService.update(user.id, {
      profileImage: url,
    });

    return {
      success: true,
      url,
      user: updatedUser,
    };
  }

  // Optional profile cover/banner — same pipeline as the avatar above.
  @Post('cover-image')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { fileSize: 1 * 1024 * 1024 }, // 1MB — client compresses first
      fileFilter: (_, file, cb) => {
        if (!file.mimetype.startsWith('image/')) {
          return cb(
            new BadRequestException('Only image files allowed'),
            false,
          );
        }
        cb(null, true);
      },
    }),
  )
  async uploadCoverImage(
    @CurrentUser() user: User,
    @UploadedFile() file: Express.Multer.File,
  ) {
    if (!file?.buffer) {
      throw new BadRequestException('Image file is required');
    }

    // 1️⃣ Upload to S3
    const { url } = await this.uploadService.uploadFile(
      user.id,
      UploadType.COVER_IMAGE,
      file,
    );

    // 2️⃣ Save URL on the user
    const updatedUser = await this.usersService.update(user.id, {
      coverImage: url,
    });

    return {
      success: true,
      url,
      user: updatedUser,
    };
  }

  // ✅ DEDICATED ENDPOINT FOR CHAT / GENERAL IMAGES
  @Post('image')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { fileSize: 1 * 1024 * 1024 }, // 1MB
      fileFilter: (_, file, cb) => {
        if (!file.mimetype.startsWith('image/')) {
          return cb(
            new BadRequestException('Only image files allowed'),
            false,
          );
        }
        cb(null, true);
      },
    }),
  )
  async uploadChatImage(
    @CurrentUser() user: User,
    @UploadedFile() file: Express.Multer.File,
  ) {
    if (!file?.buffer) {
      throw new BadRequestException('Image file is required');
    }

    const { url, key } = await this.uploadService.uploadFile(
      user.id,
      UploadType.CHAT_IMAGE,
      file,
    );

    return {
      success: true,
      url,
      key,
    };
  }
  // Voice notes for chat. Returns the S3 key only: the sender passes it back
  // in `sendMessage`, and a playable URL is issued when the message is read.
  @Post('voice-note')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { fileSize: 2 * 1024 * 1024 }, // 2MB — matches MAX_AUDIO_UPLOAD_SIZE
      fileFilter: (_, file, cb) => {
        if (!VOICE_NOTE_MIME_TYPES.includes(file.mimetype)) {
          return cb(
            new BadRequestException('Only AAC/M4A audio files allowed'),
            false,
          );
        }
        cb(null, true);
      },
    }),
  )
  async uploadVoiceNote(
    @CurrentUser() user: User,
    @UploadedFile() file: Express.Multer.File,
  ) {
    if (!file?.buffer?.length) {
      throw new BadRequestException('Audio file is required');
    }

    const { key } = await this.uploadService.uploadFile(
      user.id,
      UploadType.CHAT_AUDIO,
      file,
    );

    return { success: true, key };
  }

  // ✅ VIDEO COVER THUMBNAILS — image mimetypes, keyed under thumbnails/
  @Post('thumbnail')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { fileSize: 1 * 1024 * 1024 }, // 1MB — matches MAX_IMAGE_UPLOAD_SIZE
      fileFilter: (_, file, cb) => {
        if (!file.mimetype.startsWith('image/')) {
          return cb(
            new BadRequestException('Only image files allowed'),
            false,
          );
        }
        cb(null, true);
      },
    }),
  )
  async uploadThumbnail(
    @CurrentUser() user: User,
    @UploadedFile() file: Express.Multer.File,
  ) {
    if (!file?.buffer) {
      throw new BadRequestException('Image file is required');
    }

    const { url, key } = await this.uploadService.uploadFile(
      user.id,
      UploadType.THUMBNAIL,
      file,
    );

    return { success: true, url, key };
  }

  // The photo of a photo post. Returns the key that POST /videos takes as
  // `imageKey`; the post itself is only created by that call.
  @Post('post-image')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { fileSize: 3 * 1024 * 1024 }, // 3MB — matches MAX_POST_IMAGE_UPLOAD_SIZE
      fileFilter: (_, file, cb) => {
        if (!file.mimetype.startsWith('image/')) {
          return cb(
            new BadRequestException('Only image files allowed'),
            false,
          );
        }
        cb(null, true);
      },
    }),
  )
  async uploadPostImage(
    @CurrentUser() user: User,
    @UploadedFile() file: Express.Multer.File,
  ) {
    if (!file?.buffer) {
      throw new BadRequestException('Image file is required');
    }

    const { url, key } = await this.uploadService.uploadFile(
      user.id,
      UploadType.POST_IMAGE,
      file,
    );

    return { success: true, url, key };
  }
}
