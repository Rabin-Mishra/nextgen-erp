variable "bucket_name" {
  type        = string
  description = "Unique name of S3 bucket for database backups"
  default     = "nextgen-erp-production-backups-bucket"
}

variable "environment" {
  type        = string
  description = "Deployment environment name"
  default     = "production"
}

variable "retention_days" {
  type        = number
  description = "Number of days to retain database backup archives"
  default     = 30
}
