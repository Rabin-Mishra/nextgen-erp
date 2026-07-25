output "server_public_ip" {
  value       = module.compute.public_ip
  description = "Public IP of the deployed NextGenERP server"
}

output "backup_bucket_name" {
  value       = module.storage.bucket_name
  description = "S3 Bucket name for off-site backups"
}
