variable "aws_region" {
  type        = string
  description = "AWS region for infrastructure provisioning"
  default     = "ap-south-1"
}

variable "instance_type" {
  type        = string
  description = "Hardware tier for app server"
  default     = "t3.medium"
}

variable "ssh_key_name" {
  type        = string
  description = "Registered SSH key name"
  default     = "nextgen-prod-key"
}

variable "allowed_ssh_cidrs" {
  type        = list(string)
  description = "IP addresses allowed to connect over SSH"
  default     = ["0.0.0.0/0"]
}

variable "backup_bucket_name" {
  type        = string
  description = "Globally unique name for backup S3 bucket"
  default     = "nextgen-erp-production-backups-bucket"
}
