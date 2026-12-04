import {
  IsString, IsOptional, IsIn, IsObject, MinLength, MaxLength, Matches,
} from 'class-validator';

const STORAGE_TYPES = ['LOCAL', 'S3', 'SFTP', 'YANDEX_DISK', 'CLOUD_MAIL_RU'] as const;

// Display name only (never used in paths or commands).
const STORAGE_NAME_PATTERN = /^[a-zA-Z0-9_\-. а-яА-ЯёЁ()/:,+@#]+$/;
const STORAGE_NAME_MESSAGE =
  'Имя хранилища: буквы, цифры, пробел и символы _ - . ( ) / : , + @ #';

export class CreateStorageLocationDto {
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  @Matches(STORAGE_NAME_PATTERN, { message: STORAGE_NAME_MESSAGE })
  name!: string;

  @IsIn(STORAGE_TYPES)
  type!: string;

  // Произвольный JSON с настройками доступа: bucket, endpoint, region, accessKey, secretKey,
  // oauthToken (Yandex), username/password (Mail.ru), remotePath (LOCAL), prefix (S3), и т.д.
  // Валидация значений по type — в сервисе.
  @IsObject()
  config!: Record<string, string>;

  // Пароль репы Restic. Если пусто — используется стандартный фоллбек "qwerty"
  // (сознательный выбор: даём возможность не задавать пароль ради удобства).
  // Применим только для type=LOCAL|S3 (остальные не поддерживают Restic).
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(256)
  resticPassword?: string;
}

export class UpdateStorageLocationDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  @Matches(STORAGE_NAME_PATTERN, { message: STORAGE_NAME_MESSAGE })
  name?: string;

  @IsOptional()
  @IsObject()
  config?: Record<string, string>;
}
