output "public_ip" {
  value       = aws_instance.nextgen_app_server.public_ip
  description = "Public IP address of provisioned application server"
}

output "instance_id" {
  value       = aws_instance.nextgen_app_server.id
  description = "ID of provisioned instance"
}
