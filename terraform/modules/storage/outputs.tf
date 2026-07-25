output "bucket_name" {
  value       = aws_s3_bucket.backup_bucket.id
  description = "Name of the created backup storage bucket"
}

output "bucket_arn" {
  value       = aws_s3_bucket.backup_bucket.arn
  description = "ARN of the backup storage bucket"
}
